import type { EqualFilter, Filter, KeyValues, PaginationCursor, QueryOptions, RangeFilter } from '../types/query-types.js';
import type { LevelWrapperBatchOperation, LevelWrapperIteratorOptions, } from './level-wrapper.js';

import { isEmptyObject } from '@enbox/common';
import { lexicographicalCompare } from '../utils/string.js';
import { SortDirection } from '../types/query-types.js';
import { assertValidSubtreeFilters, FilterSelector, FilterUtility, isSubtreeFilter } from '../utils/filter.js';
import {
  countWithCompoundIndex,
  createCompoundIndexDeleteOperation,
  createCompoundIndexPutOperation,
  queryWithCompoundIndex,
  selectCompoundIndex,
} from './index-level-compound.js';
import { createLevelDatabase, LevelWrapper } from './level-wrapper.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

export type IndexLevelConfig = {
  location: string,
  createLevelDatabase?: typeof createLevelDatabase,
  compoundIndexes?: CompoundIndexDefinition[],
};

export type IndexedItem = { messageCid: string, indexes: KeyValues };

type RecordLimitParentGroupsInput = {
  candidateFilter: Filter;
  filters: Filter[];
  max: number;
  parentIds: readonly string[];
};

/** A value that can be encoded into a lexicographically sortable index key. */
type IndexableValue = string | number | boolean;

/**
 * Defines a compound index that covers multiple filter properties and a sort property.
 *
 * When a query's equality filter properties match all `properties` AND its sort property
 * matches `sortProperty`, this compound index can serve the entire query from a single
 * LevelDB range scan — no in-memory filtering or sorting required.
 *
 * Key encoding: `<prop1>\x01<prop2>\x01...\x01<sortValue>\x00<messageCid>`
 */
export type CompoundIndexDefinition = {
  /** Unique name for this compound index (used as the sublevel partition name). */
  name: string;
  /** Filter properties that must all be present as equality filters in the query. */
  properties: string[];
  /** The sort property embedded at the end of the compound key. */
  sortProperty: string;
};

const INDEX_SUBLEVEL_NAME = 'index';

export interface IndexLevelOptions {
  signal?: AbortSignal;
}

/**
 * A LevelDB implementation for indexing the messages and events stored in the DWN.
 */
export class IndexLevel {
  db: LevelWrapper<string>;
  config: IndexLevelConfig;
  private readonly _compoundIndexes: CompoundIndexDefinition[];

  constructor(config: IndexLevelConfig, db?: LevelWrapper<string>) {
    this.config = {
      createLevelDatabase,
      ...config,
    };

    this._compoundIndexes = config.compoundIndexes ?? [];

    this.db = db ?? new LevelWrapper<string>({
      location            : this.config.location,
      createLevelDatabase : this.config.createLevelDatabase,
      keyEncoding         : 'utf8'
    });
  }

  async open(): Promise<void> {
    await this.db.open();
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  /**
   * deletes everything in the underlying index db.
   */
  async clear(): Promise<void> {
    await this.db.clear();
  }

  /**
   * Put an item into the index using information that will allow it to be queried for.
   *
   * @param tenant
   * @param messageCid a unique ID that represents the item being indexed, this is also used as the cursor value in a query.
   * @param indexes - (key-value pairs) to be included as part of indexing this item. Must include at least one indexing property.
   * @param options IndexLevelOptions that include an AbortSignal.
   */
  async put(
    tenant: string,
    messageCid: string,
    indexes: KeyValues,
    options?: IndexLevelOptions
  ): Promise<void> {
    const indexOps = await this.createPutOperations(tenant, messageCid, indexes);
    const tenantPartition = await this.db.partition(tenant);
    await tenantPartition.batch(indexOps, options);
  }

  /**
   * Creates the batch operations for indexing an item without executing them.
   */
  async createPutOperations(
    tenant: string,
    messageCid: string,
    indexes: KeyValues,
  ): Promise<LevelWrapperBatchOperation<string>[]> {
    // ensure we have something valid to index
    if (isEmptyObject(indexes)) {
      throw new DwnError(DwnErrorCode.IndexMissingIndexableProperty, 'Index must include at least one valid indexable property');
    }

    const item: IndexedItem = { messageCid, indexes };
    const opCreationPromises: Promise<LevelWrapperBatchOperation<string>>[] = [];

    // create an index entry for each property index
    // these indexes are all sortable lexicographically.
    for (const indexName in indexes) {
      const indexValue = indexes[indexName];
      if (Array.isArray(indexValue)) {
        for (const indexValueItem of indexValue) {
          const partitionOperationPromise = this.createPutIndexedItemOperation(tenant, item, indexName, indexValueItem);
          opCreationPromises.push(partitionOperationPromise);
        }
      } else {
        const partitionOperationPromise = this.createPutIndexedItemOperation(tenant, item, indexName, indexValue);
        opCreationPromises.push(partitionOperationPromise);
      }
    }

    // create compound index entries for any registered compound indexes whose properties are all present in the indexes.
    for (const compoundIndex of this._compoundIndexes) {
      const compoundOp = createCompoundIndexPutOperation(
        this.db, tenant, item, compoundIndex, IndexLevel.encodeValue, IndexLevel.delimiter
      );
      if (compoundOp !== undefined) {
        opCreationPromises.push(compoundOp);
      }
    }

    // create a reverse lookup for the sortedIndex values. This is used during deletion and cursor starting point lookup.
    const partitionOperationPromise = this.createOperationForIndexesLookupPartition(
      tenant,
      { type: 'put', key: messageCid, value: JSON.stringify(indexes) }
    );
    opCreationPromises.push(partitionOperationPromise);

    return Promise.all(opCreationPromises);
  }

  /**
   *  Deletes all of the index data associated with the item.
   */
  async delete(tenant: string, messageCid: string, options?: IndexLevelOptions): Promise<void> {
    const indexOps = await this.createDeleteOperations(tenant, messageCid);
    if (indexOps.length === 0) {
      return;
    }

    const tenantPartition = await this.db.partition(tenant);
    await tenantPartition.batch(indexOps, options);
  }

  /**
   * Creates the batch operations for removing an item's index data without executing them.
   */
  async createDeleteOperations(tenant: string, messageCid: string): Promise<LevelWrapperBatchOperation<string>[]> {
    const opCreationPromises: Promise<LevelWrapperBatchOperation<string>>[] = [];

    const indexes = await this.getIndexes(tenant, messageCid);
    if (indexes === undefined) {
      // invalid messageCid
      return [];
    }

    // delete the reverse lookup
    const partitionOperationPromise = this.createOperationForIndexesLookupPartition(tenant, { type: 'del', key: messageCid });
    opCreationPromises.push(partitionOperationPromise);

    // delete the keys for each index
    for (const indexName in indexes) {
      const indexValue = indexes[indexName];
      if (Array.isArray(indexValue)) {
        for (const indexValueItem of indexValue) {
          const partitionOperationPromise = this.createDeleteIndexedItemOperation(tenant, messageCid, indexName, indexValueItem);
          opCreationPromises.push(partitionOperationPromise);
        }
      } else {
        const partitionOperationPromise = this.createDeleteIndexedItemOperation(tenant, messageCid, indexName, indexValue);
        opCreationPromises.push(partitionOperationPromise);
      }
    }

    // delete compound index entries
    for (const compoundIndex of this._compoundIndexes) {
      const compoundOp = createCompoundIndexDeleteOperation(
        this.db, tenant, messageCid, indexes, compoundIndex, IndexLevel.encodeValue, IndexLevel.delimiter
      );
      if (compoundOp !== undefined) {
        opCreationPromises.push(compoundOp);
      }
    }

    return Promise.all(opCreationPromises);
  }

  /**
   * Creates an IndexLevel `put` operation for indexing an item, creating a partition by `tenant` and by `indexName`
   */
  private async createPutIndexedItemOperation(
    tenant: string,
    item: IndexedItem,
    indexName: string,
    indexValue: IndexableValue
  ): Promise<LevelWrapperBatchOperation<string>> {
    const { messageCid } = item;

    // The key is the indexValue followed by the messageCid as a tie-breaker.
    // for example if the property is messageTimestamp the key would look like:
    // '"2023-05-25T18:23:29.425008Z"\u0000bafyreigs3em7lrclhntzhgvkrf75j2muk6e7ypq3lrw3ffgcpyazyw6pry'
    const key = IndexLevel.keySegmentJoin(IndexLevel.encodeValue(indexValue), messageCid);

    return this.createOperationForIndexPartition(
      tenant,
      indexName,
      { type: 'put', key, value: JSON.stringify(item) }
    );
  }

  /**
   * Creates an IndexLevel `del` operation for deleting an item, creating a partition by `tenant` and by `indexName`
   */
  private async createDeleteIndexedItemOperation(
    tenant: string,
    messageCid: string,
    indexName: string,
    indexValue: string | number | boolean
  ): Promise<LevelWrapperBatchOperation<string>> {

    // The key is the indexValue followed by the messageCid as a tie-breaker.
    // for example if the property is messageTimestamp the key would look like:
    // '"2023-05-25T18:23:29.425008Z"\u0000bafyreigs3em7lrclhntzhgvkrf75j2muk6e7ypq3lrw3ffgcpyazyw6pry'
    const key = IndexLevel.keySegmentJoin(IndexLevel.encodeValue(indexValue), messageCid);

    return this.createOperationForIndexPartition(
      tenant,
      indexName,
      { type: 'del', key }
    );
  }

  /**
   * Wraps the given operation as an operation for the specified index partition.
   */
  private async createOperationForIndexPartition(tenant: string, indexName: string, operation: LevelWrapperBatchOperation<string>)
    : Promise<LevelWrapperBatchOperation<string>> {
    // we write the index entry into a sublevel-partition of tenantPartition.
    // putting each index entry within a sublevel allows the levelDB system to calculate a gt minKey and lt maxKey for each of the properties
    // this prevents them from clashing, especially when iterating in reverse without iterating through other properties.
    const tenantPartition = await this.db.partition(tenant);
    const indexPartitionName = IndexLevel.getIndexPartitionName(indexName);
    const partitionOperation = tenantPartition.createPartitionOperation(indexPartitionName, operation);
    return partitionOperation;
  }

  /**
   * Wraps the given operation as an operation for the messageCid to indexes lookup partition.
   */
  private async createOperationForIndexesLookupPartition(tenant: string, operation: LevelWrapperBatchOperation<string>)
    : Promise<LevelWrapperBatchOperation<string>> {
    const tenantPartition = await this.db.partition(tenant);
    const partitionOperation = tenantPartition.createPartitionOperation(INDEX_SUBLEVEL_NAME, operation);
    return partitionOperation;
  }

  private static getIndexPartitionName(indexName: string): string {
    // we create index partition names in __${indexName}__ wrapping so they do not clash with other sublevels that are created for other purposes.
    return `__${indexName}__`;
  }

  /**
   * Gets the index partition of the given indexName.
   */
  private async getIndexPartition(tenant: string, indexName: string): Promise<LevelWrapper<string>> {
    const indexPartitionName = IndexLevel.getIndexPartitionName(indexName);
    return (await this.db.partition(tenant)).partition(indexPartitionName);
  }

  /**
   * Gets the messageCid to indexes lookup partition.
   */
  private async getIndexesLookupPartition(tenant: string): Promise<LevelWrapper<string>> {
    return (await this.db.partition(tenant)).partition(INDEX_SUBLEVEL_NAME);
  }

  /**
   * Queries the index for items that match the filters. If no filters are provided, all items are returned.
   *
   * Query strategy selection (in priority order):
   * 1. **Compound index**: If a single filter matches a registered compound index (all equality properties + sort property),
   *    the entire query is served from a single LevelDB range scan. Supports cursors natively.
   * 2. **In-memory paging**: For "concise" filters without cursors. Scans the most selective property index, verifies in memory.
   * 3. **Iterator paging**: Default fallback. Scans the sort property index, testing each item against the filter.
   *
   * @param filters Array of filters that are treated as an OR query.
   * @param queryOptions query options for sort and pagination, requires at least `sortProperty`. The default sort direction is ascending.
   * @param options IndexLevelOptions that include an AbortSignal.
   * @returns {IndexedItem[]} an array of `IndexedItem` that match the given filters.
   */
  async query(tenant: string, filters: Filter[], queryOptions: QueryOptions, options?: IndexLevelOptions): Promise<IndexedItem[]> {
    assertValidSubtreeFilters(filters);

    // Strategy 1: try compound index for single-filter queries
    const compoundQuery = this.queryUsingCompoundIndex(tenant, filters, queryOptions, options);
    if (compoundQuery !== undefined) {
      return compoundQuery;
    }

    // Strategy 2: in-memory paging for concise filters
    if (IndexLevel.shouldQueryWithInMemoryPaging(filters, queryOptions)) {
      return this.queryWithInMemoryPaging(tenant, filters, queryOptions, options);
    }

    // Strategy 3: iterator paging (default)
    return this.queryWithIteratorPaging(tenant, filters, queryOptions, options);
  }

  /**
   * Queries one bounded page without selecting the in-memory strategy.
   *
   * Projection callers use this when they must close the outer iterator before
   * opening related index ranges. A matching compound index is preferred;
   * otherwise the requested-sort index is streamed directly.
   */
  async queryWithBoundedPaging(
    tenant: string,
    filters: Filter[],
    queryOptions: QueryOptions,
    options?: IndexLevelOptions,
  ): Promise<IndexedItem[]> {
    assertValidSubtreeFilters(filters);

    const compoundQuery = this.queryUsingCompoundIndex(tenant, filters, queryOptions, options);
    return compoundQuery ?? this.queryWithIteratorPaging(tenant, filters, queryOptions, options);
  }

  private queryUsingCompoundIndex(
    tenant: string,
    filters: Filter[],
    queryOptions: QueryOptions,
    options?: IndexLevelOptions,
  ): Promise<IndexedItem[]> | undefined {
    if (filters.length !== 1 || isEmptyObject(filters[0])) {
      return undefined;
    }

    const compoundIndex = selectCompoundIndex(filters[0], queryOptions, this._compoundIndexes);
    if (compoundIndex === undefined) {
      return undefined;
    }

    return queryWithCompoundIndex(
      this.db, tenant, filters[0], queryOptions, compoundIndex,
      IndexLevel.encodeValue, IndexLevel.delimiter,
      this.queryWithIteratorPaging.bind(this), options
    );
  }

  /**
   * Counts the number of items that match the given filters without loading full records.
   *
   * When a compound index covers the query, counting is a simple key iteration without value deserialization.
   * Otherwise, falls back to counting via the existing query strategies.
   */
  async count(tenant: string, filters: Filter[], queryOptions: Omit<QueryOptions, 'limit' | 'cursor'>,
    options?: IndexLevelOptions): Promise<number> {
    assertValidSubtreeFilters(filters);

    // try compound index for single-filter queries
    if (filters.length === 1 && !isEmptyObject(filters[0])) {
      const compoundResult = selectCompoundIndex(filters[0], { ...queryOptions }, this._compoundIndexes);
      if (compoundResult !== undefined) {
        return countWithCompoundIndex(
          this.db, tenant, filters[0], compoundResult,
          IndexLevel.encodeValue, this.query.bind(this), options
        );
      }
    }

    // fallback: run a full query without limit and count the results
    const results = await this.query(tenant, filters, { ...queryOptions }, options);
    return results.length;
  }

  /**
   * Finds the inclusive rank boundary for one `$recordLimit` parent group.
   *
   * The existing `parentId` index keeps the scan isolated to one nested-record
   * group. Root records have no `parentId`, so they are read from the exact
   * `modulePath` range and explicitly fenced to rows without a parent. The
   * bounded max-heap retains only the earliest `max` rank keys while the range
   * is streamed; no group-sized array is materialized.
   */
  public async findRecordLimitRankCutoff(
    tenant: string,
    candidateFilter: Filter,
    parentId: string | undefined,
    max: number,
    options?: IndexLevelOptions,
  ): Promise<string | undefined> {
    if (!Number.isInteger(max) || max < 1) {
      throw new TypeError(`IndexLevel: record-limit max must be a positive integer.`);
    }

    const modulePath = candidateFilter.modulePath;
    if (typeof modulePath !== 'string') {
      throw new TypeError(`IndexLevel: record-limit candidate filter must contain one modulePath.`);
    }

    const indexName = parentId === undefined ? 'modulePath' : 'parentId';
    const indexValue = parentId ?? modulePath;
    const rankHeap: string[] = [];

    for await (const item of this.iterateExactMatches(tenant, indexName, indexValue, options)) {
      if ((parentId === undefined && item.indexes.parentId !== undefined) ||
          !FilterUtility.matchFilter(item.indexes, candidateFilter)) {
        continue;
      }

      IndexLevel.addToRecordLimitRankHeap(
        rankHeap,
        IndexLevel.createRecordLimitRankKey(item.indexes),
        max,
      );
    }

    return rankHeap[0];
  }

  /**
   * Queries the bounded occupants of explicitly selected direct-parent groups.
   * Occupancy is resolved before caller filters, then the survivors are globally
   * sorted and paginated using ordinary IndexLevel cursor semantics.
   */
  public async queryRecordLimitParentGroups(
    tenant: string,
    input: RecordLimitParentGroupsInput & { queryOptions: QueryOptions },
    options?: IndexLevelOptions,
  ): Promise<IndexedItem[]> {
    assertValidSubtreeFilters([input.candidateFilter, ...input.filters]);
    const { filters, queryOptions } = input;
    const { cursor, limit, sortDirection = SortDirection.Ascending, sortProperty } = queryOptions;
    if (limit !== undefined && limit <= 0) {
      return [];
    }

    const cursorStartingKey = cursor === undefined ? undefined : this.createStartingKeyFromCursor(cursor);
    const compareItems = (left: IndexedItem, right: IndexedItem): number =>
      this.sortItems(left, right, sortProperty, sortDirection);
    const matches: IndexedItem[] = [];

    for await (const item of this.iterateRecordLimitParentGroupOccupants(tenant, input, options)) {
      if (item.indexes[sortProperty] === undefined ||
          !FilterUtility.matchAnyFilter(item.indexes, filters) ||
          (cursorStartingKey !== undefined &&
            !this.isItemAfterCursor(item, sortDirection, sortProperty, cursorStartingKey))) {
        continue;
      }

      matches.push(item);
    }

    matches.sort(compareItems);
    return limit === undefined ? matches : matches.slice(0, limit);
  }

  /** Counts the bounded occupants of explicitly selected direct-parent groups. */
  public async countRecordLimitParentGroups(
    tenant: string,
    input: RecordLimitParentGroupsInput & { sortProperty: string },
    options?: IndexLevelOptions,
  ): Promise<number> {
    assertValidSubtreeFilters([input.candidateFilter, ...input.filters]);
    let count = 0;
    for await (const item of this.iterateRecordLimitParentGroupOccupants(tenant, input, options)) {
      if (item.indexes[input.sortProperty] !== undefined &&
          FilterUtility.matchAnyFilter(item.indexes, input.filters)) {
        count++;
      }
    }
    return count;
  }

  /** Streams occupants from exact parentId ranges without opening the requested-sort index. */
  private async * iterateRecordLimitParentGroupOccupants(
    tenant: string,
    input: RecordLimitParentGroupsInput,
    options?: IndexLevelOptions,
  ): AsyncGenerator<IndexedItem> {
    for (const parentId of new Set(input.parentIds)) {
      const candidateFilter: Filter = { ...input.candidateFilter, parentId };
      const cutoff = await this.findRecordLimitRankCutoff(
        tenant,
        candidateFilter,
        parentId,
        input.max,
        options,
      );
      if (cutoff === undefined) {
        continue;
      }

      for await (const item of this.iterateExactMatches(tenant, 'parentId', parentId, options)) {
        if (FilterUtility.matchFilter(item.indexes, candidateFilter) &&
            lexicographicalCompare(IndexLevel.createRecordLimitRankKey(item.indexes), cutoff) <= 0) {
          yield item;
        }
      }
    }
  }

  /**
   * Builds the deterministic `$recordLimit` rank key: oldest creation time,
   * then record ID. Message CID deliberately does not participate because
   * occupancy belongs to the logical record, not a particular update.
   */
  public static createRecordLimitRankKey(indexes: KeyValues): string {
    const { dateCreated, recordId } = indexes;
    if (typeof dateCreated !== 'string' || typeof recordId !== 'string') {
      throw new TypeError(`IndexLevel: record-limit candidates require string dateCreated and recordId indexes.`);
    }

    return IndexLevel.keySegmentJoin(IndexLevel.encodeValue(dateCreated), IndexLevel.encodeValue(recordId));
  }

  private static addToRecordLimitRankHeap(
    heap: string[],
    value: string,
    max: number,
  ): void {
    if (heap.length < max) {
      heap.push(value);
      IndexLevel.siftRecordLimitRankHeapUp(heap, heap.length - 1);
      return;
    }

    if (lexicographicalCompare(value, heap[0]) >= 0) {
      return;
    }

    heap[0] = value;
    IndexLevel.siftRecordLimitRankHeapDown(heap, 0);
  }

  private static siftRecordLimitRankHeapUp(
    heap: string[],
    startIndex: number,
  ): void {
    let index = startIndex;
    while (index > 0) {
      const parentIndex = (index - 1) >>> 1;
      if (lexicographicalCompare(heap[parentIndex], heap[index]) >= 0) {
        return;
      }

      [heap[parentIndex], heap[index]] = [heap[index], heap[parentIndex]];
      index = parentIndex;
    }
  }

  private static siftRecordLimitRankHeapDown(
    heap: string[],
    startIndex: number,
  ): void {
    let index = startIndex;
    while (true) {
      const leftIndex = index * 2 + 1;
      if (leftIndex >= heap.length) {
        return;
      }

      const rightIndex = leftIndex + 1;
      const largerChildIndex = rightIndex < heap.length &&
        lexicographicalCompare(heap[rightIndex], heap[leftIndex]) > 0
        ? rightIndex
        : leftIndex;
      if (lexicographicalCompare(heap[index], heap[largerChildIndex]) >= 0) {
        return;
      }

      [heap[index], heap[largerChildIndex]] = [heap[largerChildIndex], heap[index]];
      index = largerChildIndex;
    }
  }

  /**
   * Queries the sort property index for items that match the filters. If no filters are provided, all items are returned.
   * This query is a linear iterator over the sorted index, checking each item for a match.
   * If a cursor is provided it starts the iteration from the cursor point.
   */
  async queryWithIteratorPaging(
    tenant: string,
    filters: Filter[],
    queryOptions: QueryOptions,
    options?: IndexLevelOptions
  ): Promise<IndexedItem[]> {
    const { cursor: queryCursor , limit } = queryOptions;

    // if there is a cursor we fetch the starting key given the sort property, otherwise we start from the beginning of the index.
    const startKey = queryCursor ? this.createStartingKeyFromCursor(queryCursor) : '';

    const matches: IndexedItem[] = [];
    for await ( const item of this.getIndexIterator(tenant, startKey, queryOptions, options)) {
      if (limit !== undefined && limit === matches.length) {
        break;
      }

      const { indexes } = item;
      if (FilterUtility.matchAnyFilter(indexes, filters)) {
        matches.push(item);
      }
    }

    return matches;
  }

  /**
   * Creates an AsyncGenerator that returns each sorted index item given a specific sortProperty.
   * If a cursor is passed, the starting value (gt or lt) is derived from that.
   */
  private async * getIndexIterator(
    tenant: string, startKey:string, queryOptions: QueryOptions, options?: IndexLevelOptions
  ): AsyncGenerator<IndexedItem> {
    const { sortProperty, sortDirection = SortDirection.Ascending, cursor } = queryOptions;

    const iteratorOptions: LevelWrapperIteratorOptions<string> = {
      gt: startKey
    };

    // if we are sorting in descending order we can iterate in reverse.
    if (sortDirection === SortDirection.Descending) {
      iteratorOptions.reverse = true;

      // if a cursor is provided and we are sorting in descending order, the startKey should be the upper bound.
      if (cursor !== undefined) {
        iteratorOptions.lt = startKey;
        delete iteratorOptions.gt;
      }
    }

    const sortPartition = await this.getIndexPartition(tenant, sortProperty);
    for await (const [ _, val ] of sortPartition.iterator(iteratorOptions, options)) {
      const { indexes, messageCid } = JSON.parse(val);
      yield { indexes, messageCid };
    }
  }

  /**
   * Creates the starting point for a LevelDB query given an messageCid as a cursor and the indexed property.
   * Used as (gt) for ascending queries, or (lt) for descending queries.
   */
  private createStartingKeyFromCursor(cursor: PaginationCursor): string {
    const { messageCid , value } = cursor;
    return IndexLevel.keySegmentJoin(IndexLevel.encodeValue(value), messageCid);
  }

  /**
   * Returns a PaginationCursor using the last item of a given array of IndexedItems.
   * If the given array is empty, undefined is returned.
   *
   * @throws {DwnError} if the sort property or cursor value is invalid.
   */
  static createCursorFromLastArrayItem(items: IndexedItem[], sortProperty: string): PaginationCursor | undefined {
    if (items.length > 0) {
      return this.createCursorFromItem(items.at(-1)!, sortProperty);
    }
  }

  /**
   * Creates a PaginationCursor from a given IndexedItem and sortProperty.
   *
   * @throws {DwnError} if the sort property or cursor value is invalid.
   */
  static createCursorFromItem(item: IndexedItem, sortProperty: string): PaginationCursor {
    const { messageCid , indexes } = item;
    const value = indexes[sortProperty];

    if (value === undefined) {
      throw new DwnError(DwnErrorCode.IndexInvalidCursorSortProperty, `the sort property '${sortProperty}' is not defined within the given item.`);
    }

    // we only support cursors for string or number types
    if (typeof value === 'boolean' || Array.isArray(value)) {
      throw new DwnError(
        DwnErrorCode.IndexInvalidCursorValueType,
        `only string or number values are supported for cursors, a(n) ${typeof value} was given.`
      );
    }

    return { messageCid , value };
  }

  /**
   * Queries the provided searchFilters asynchronously, returning results that match the matchFilters.
   *
   * @param filters the filters passed to the parent query.
   * @param searchFilters the modified filters used for the LevelDB query to search for a subset of items to match against.
   *
   * @throws {DwnErrorCode.IndexLevelInMemoryInvalidSortProperty} if an invalid sort property is provided.
   */
  async queryWithInMemoryPaging(
    tenant: string,
    filters: Filter[],
    queryOptions: QueryOptions,
    options?: IndexLevelOptions
  ): Promise<IndexedItem[]> {
    const { sortProperty, sortDirection = SortDirection.Ascending, cursor: queryCursor, limit } = queryOptions;

    // we get the cursor start key here so that we match the failing behavior of `queryWithIteratorPaging`
    const cursorStartingKey = queryCursor ? this.createStartingKeyFromCursor(queryCursor) : undefined;

    // we create a matches map so that we can short-circuit matched items within the async single query below.
    const matches:Map<string, IndexedItem> = new Map();

    // If the filter is empty, we just give it an empty filter so that we can iterate over all the items later in executeSingleFilterQuery().
    // We could do the iteration here, but it would be duplicating the same logic, so decided to just setup the data structure here.
    if (filters.length === 0) {
      filters = [{}];
    }

    try {
      // Execute filters sequentially rather than with Promise.all.
      // Firefox's IndexedDB implementation has two related async issues that cause flaky failures:
      //   1. Concurrent cursors/transactions can silently miss recently-committed data
      //   2. A read transaction opened immediately after a write transaction's oncomplete event
      //      can fail to see the written data (write-read race)
      // Serializing eliminates both races. Performance impact is negligible: only 3 call sites
      // (non-owner RecordsQuery/Subscribe/Count) ever pass multiple filters, and each filter
      // reduces to a single bounded LevelDB range scan completing in single-digit ms.
      // See: https://github.com/enboxorg/enbox/issues/264
      for (const filter of filters) {
        await this.executeSingleFilterQuery(tenant, filter, sortProperty, matches, options);
      }
    } catch (error) {
      if (options?.signal?.aborted && Object.is(error, options.signal.reason)) {
        throw error;
      }

      if (error instanceof DwnError && error.code === DwnErrorCode.IndexInvalidSortPropertyInMemory) {
        // return empty results if the sort property is invalid.
        return [];
      }

      throw error;
    }

    const sortedValues = [...matches.values()].sort((a,b) => this.sortItems(a,b, sortProperty, sortDirection));

    const start = cursorStartingKey === undefined ? 0 : this.findCursorStartingIndex(sortedValues, sortDirection, sortProperty, cursorStartingKey);
    if (start < 0) {
      // if the provided cursor does not come before any of the results, we return no results
      return [];
    }

    const end = limit === undefined ? undefined : start + limit;
    return sortedValues.slice(start, end);
  }

  /**
   * Execute a filtered query against a single filter and return all results.
   *
   * Sub-queries (exact match, range, OneOf) are executed sequentially to avoid opening
   * multiple concurrent IndexedDB cursors. Firefox's IDB implementation intermittently
   * drops results when cursors overlap — see https://github.com/enboxorg/enbox/issues/264
   */
  private async executeSingleFilterQuery(
    tenant: string,
    filter: Filter,
    sortProperty: string,
    matches: Map<string, IndexedItem>,
    levelOptions?: IndexLevelOptions
  ): Promise<void> {

    // Collects results from each sub-query sequentially to avoid concurrent IndexedDB cursor races in Firefox.
    const processResults = (indexItems: IndexedItem[]): void => {
      for (const indexedItem of indexItems) {
        // short circuit: if a data is already included to the final matched key set (by a different `Filter`),
        // no need to evaluate if the data satisfies this current filter being evaluated
        // otherwise check that the item is a match.
        if (matches.has(indexedItem.messageCid) || !FilterUtility.matchFilter(indexedItem.indexes, filter)) {
          continue;
        }

        // ensure that each matched item has the sortProperty, otherwise fail the entire query.
        if (indexedItem.indexes[sortProperty] === undefined) {
          throw new DwnError(DwnErrorCode.IndexInvalidSortPropertyInMemory, `invalid sort property ${sortProperty}`);
        }

        matches.set(indexedItem.messageCid, indexedItem);
      }
    };

    // If the filter is empty, then we just iterate over one of the indexes that contains all the records and return all items.
    if (isEmptyObject(filter)) {
      const allItems = await this.getAllItems(tenant, sortProperty, levelOptions);
      processResults(allItems);
      return;
    }

    // else the filter is not empty
    const searchFilter = FilterSelector.reduceFilter(filter);
    for (const propertyName in searchFilter) {
      const propertyFilter = searchFilter[propertyName];
      // We will find the union of these many individual queries later.
      if (FilterUtility.isEqualFilter(propertyFilter)) {
        // propertyFilter is an EqualFilter, meaning it is a non-object primitive type
        const exactMatches = await this.filterExactMatches(tenant, propertyName, propertyFilter, levelOptions);
        processResults(exactMatches);
      } else if (FilterUtility.isOneOfFilter(propertyFilter)) {
        // `propertyFilter` is a OneOfFilter
        // Support OR matches by querying for each value separately and sequentially.
        for (const propertyValue of new Set(propertyFilter)) {
          const exactMatches = await this.filterExactMatches(tenant, propertyName, propertyValue, levelOptions);
          processResults(exactMatches);
        }
      } else if (isSubtreeFilter(propertyFilter)) {
        const exactMatches = await this.filterExactMatches(tenant, propertyName, propertyFilter.subtree, levelOptions);
        processResults(exactMatches);

        const descendantMatches = await this.filterSubtreeDescendantMatches(
          tenant,
          propertyName,
          propertyFilter.subtree,
          levelOptions,
        );
        processResults(descendantMatches);
      } else if (FilterUtility.isRangeFilter(propertyFilter)) {
        // `propertyFilter` is a `RangeFilter`
        const rangeMatches = await this.filterRangeMatches(tenant, propertyName, propertyFilter, levelOptions);
        processResults(rangeMatches);
      }
    }
  }

  private async getAllItems(tenant: string, sortProperty: string, levelOptions?: IndexLevelOptions): Promise<IndexedItem[]> {
    const filterPartition = await this.getIndexPartition(tenant, sortProperty);
    const items: IndexedItem[] = [];
    for await (const [ _key, value ] of filterPartition.iterator(undefined, levelOptions)) {
      items.push(JSON.parse(value) as IndexedItem);
    }
    return items;
  }

  /**
   * Returns items that match the exact property and value.
   */
  private async filterExactMatches(
    tenant:string,
    propertyName: string,
    propertyValue: EqualFilter,
    options?: IndexLevelOptions
  ): Promise<IndexedItem[]> {
    const matches: IndexedItem[] = [];
    for await (const item of this.iterateExactMatches(tenant, propertyName, propertyValue, options)) {
      matches.push(item);
    }
    return matches;
  }

  /** Streams one exact property-value range without materializing the range. */
  private async * iterateExactMatches(
    tenant: string,
    propertyName: string,
    propertyValue: EqualFilter,
    options?: IndexLevelOptions,
  ): AsyncGenerator<IndexedItem> {
    const matchPrefix = IndexLevel.keySegmentJoin(IndexLevel.encodeValue(propertyValue));
    const filterPartition = await this.getIndexPartition(tenant, propertyName);

    for await (const [key, value] of filterPartition.iterator({ gt: matchPrefix }, options)) {
      if (!key.startsWith(matchPrefix)) {
        return;
      }
      yield JSON.parse(value) as IndexedItem;
    }
  }

  /**
   * Returns every slash-delimited descendant of one hierarchical path.
   *
   * The lower bound removes JSON's closing quote so it is the encoded key
   * prefix itself. ASCII `/` and `0` are adjacent in the store's lexicographic
   * ordering, making `path0` the first value outside that prefix without
   * relying on a finite Unicode sentinel.
   */
  private async filterSubtreeDescendantMatches(
    tenant: string,
    propertyName: string,
    subtree: string,
    options?: IndexLevelOptions,
  ): Promise<IndexedItem[]> {
    const encodedPrefix = IndexLevel.encodeValue(`${subtree}/`).slice(0, -1);
    const iteratorOptions: LevelWrapperIteratorOptions<string> = {
      gte : encodedPrefix,
      lt  : IndexLevel.encodeValue(`${subtree}0`),
    };

    const filterPartition = await this.getIndexPartition(tenant, propertyName);
    const matches: IndexedItem[] = [];
    for await (const [ _key, value ] of filterPartition.iterator(iteratorOptions, options)) {
      matches.push(JSON.parse(value) as IndexedItem);
    }
    return matches;
  }

  /**
   * Returns items that match the range filter.
   *
   * For `lte` bounds, the encoded value is extended with a trailing `\xff` so that composite keys
   * of the form `<encodedValue>\x00<messageCid>` are naturally included in the range scan,
   * eliminating the need for a separate exact-match query.
   */
  private async filterRangeMatches(
    tenant: string,
    propertyName: string,
    rangeFilter: RangeFilter,
    options?: IndexLevelOptions
  ): Promise<IndexedItem[]> {
    const iteratorOptions: LevelWrapperIteratorOptions<string> = {};
    for (const comparator in rangeFilter) {
      const comparatorName = comparator as keyof RangeFilter;
      const encodedValue = IndexLevel.encodeValue(rangeFilter[comparatorName]!);
      if (comparatorName === 'lte') {
        // Extend the lte bound so that composite keys `<encodedValue>\x00<messageCid>` are included.
        // Since \x00 < \xff, any key starting with encodedValue followed by the \x00 delimiter
        // will be lexicographically less than encodedValue + \xff.
        iteratorOptions[comparatorName] = encodedValue + '\xff';
      } else {
        iteratorOptions[comparatorName] = encodedValue;
      }
    }

    // if there is no lower bound specified (`gt` or `gte`), we need to iterate from the upper bound,
    // so that we will iterate over all the matches before hitting mismatches.
    if (iteratorOptions.gt === undefined && iteratorOptions.gte === undefined) {
      iteratorOptions.reverse = true;
    }

    const matches: IndexedItem[] = [];
    const filterPartition = await this.getIndexPartition(tenant, propertyName);

    for await (const [ key, value ] of filterPartition.iterator(iteratorOptions, options)) {
      // if "greater-than" is specified, skip all keys that contain the exact value given in the "greater-than" condition
      if ('gt' in rangeFilter && this.extractIndexValueFromKey(key) === IndexLevel.encodeValue(rangeFilter.gt!)) {
        continue;
      }
      matches.push(JSON.parse(value) as IndexedItem);
    }

    return matches;
  }

  /**
   * Sorts Items lexicographically in ascending or descending order given a specific indexName, using the messageCid as a tie breaker.
   * We know the indexes include the indexName and they are only of string or number type and not Arrays or booleans.
   * because they have already been checked within executeSingleFilterQuery.
   */
  private sortItems(itemA: IndexedItem, itemB: IndexedItem, indexName: string, direction: SortDirection): number {
    const itemAValue = itemA.indexes[indexName] as string | number;
    const itemBValue = itemB.indexes[indexName] as string | number;

    const aCompareValue = IndexLevel.encodeValue(itemAValue) + itemA.messageCid;
    const bCompareValue = IndexLevel.encodeValue(itemBValue) + itemB.messageCid;

    return direction === SortDirection.Ascending ?
      lexicographicalCompare(aCompareValue, bCompareValue) :
      lexicographicalCompare(bCompareValue, aCompareValue);
  }

  /**
   * Find the starting position for pagination within the IndexedItem array using binary search.
   * Returns the index of the first item after the cursor, or -1 if no such item exists.
   *
   * Since the array is already sorted, binary search provides O(log n) performance instead of O(n).
   */
  private findCursorStartingIndex(items: IndexedItem[], sortDirection: SortDirection, sortProperty: string, cursorStartingKey: string): number {
    // binary search for the first item after the cursor
    let low = 0;
    let high = items.length;

    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.isItemAfterCursor(items[mid], sortDirection, sortProperty, cursorStartingKey)) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }

    return low < items.length ? low : -1;
  }

  private isItemAfterCursor(
    item: IndexedItem,
    sortDirection: SortDirection,
    sortProperty: string,
    cursorStartingKey: string,
  ): boolean {
    const { messageCid, indexes } = item;
    const sortValue = indexes[sortProperty] as string | number;
    const itemCompareValue = IndexLevel.keySegmentJoin(IndexLevel.encodeValue(sortValue), messageCid);

    return sortDirection === SortDirection.Ascending ?
      itemCompareValue > cursorStartingKey :
      itemCompareValue < cursorStartingKey;
  }

  /**
   * Gets the indexes given an messageCid. This is a reverse lookup to construct starting keys, as well as deleting indexed items.
   */
  private async getIndexes(tenant: string, messageCid: string): Promise<KeyValues|undefined> {
    const indexesLookupPartition = await this.getIndexesLookupPartition(tenant);
    const serializedIndexes = await indexesLookupPartition.get(messageCid);
    if (serializedIndexes === undefined) {
      // invalid messageCid
      return;
    }

    return JSON.parse(serializedIndexes) as KeyValues;
  }

  /**
   * Given a key from an indexed partitioned property key.
   *  ex:
   *    key: '"2023-05-25T11:22:33.000000Z"\u0000bayfreigu....'
   *    returns "2023-05-25T11:22:33.000000Z"
   */
  private extractIndexValueFromKey(key: string): string {
    const [value] = key.split(IndexLevel.delimiter);
    return value;
  }

  /**
   * Joins the given values using the `\x00` (\u0000) character.
   */
  private static readonly delimiter = `\x00`;
  private static keySegmentJoin(...values: string[]): string {
    return values.join(IndexLevel.delimiter);
  }

  /**
   *  Encodes a numerical value as a string for lexicographical comparison.
   *  If the number is positive it simply pads it with leading zeros.
   *  ex.: input:  1024 => "0000000000001024"
   *       input: -1024 => "!9007199254739967"
   *
   * @param value the number to encode.
   * @returns a string representation of the number.
   */
  static encodeNumberValue(value: number): string {
    const NEGATIVE_OFFSET = Number.MAX_SAFE_INTEGER;
    const NEGATIVE_PREFIX = '!'; // this will be sorted below positive numbers lexicographically
    const PADDING_LENGTH = String(Number.MAX_SAFE_INTEGER).length;

    const prefix: string = value < 0 ? NEGATIVE_PREFIX : '';
    const offset: number = value < 0 ? NEGATIVE_OFFSET : 0;
    return prefix + String(value + offset).padStart(PADDING_LENGTH, '0');
  }

  /**
   * Encodes an indexed value to a string
   *
   * NOTE: we currently only use this for strings, numbers and booleans.
   */
  static encodeValue(value: string | number | boolean): string {
    if (typeof value === 'number') {
      return this.encodeNumberValue(value);
    } else {
      return JSON.stringify(value);
    }
  }

  // =========================================================================
  // Query strategy selection
  // =========================================================================

  private static shouldQueryWithInMemoryPaging(filters: Filter[], queryOptions: QueryOptions): boolean {
    for (const filter of filters) {
      if (!IndexLevel.isFilterConcise(filter, queryOptions)) {
        return false;
      }
    }

    // only use in-memory paging if all filters are concise
    return true;
  }

  public static isFilterConcise(filter: Filter, queryOptions: QueryOptions): boolean {
    // if there is a specific recordId in the filter, return true immediately.
    if (filter.recordId !== undefined) {
      return true;
    }

    // unless a recordId is present, if there is a cursor we never use in memory paging
    if (queryOptions.cursor !== undefined) {
      return false;
    }
    // NOTE: remaining conditions will not have cursor
    if (
      filter.modulePath !== undefined ||
      filter.contextId !== undefined ||
      filter.parentId !== undefined ||
      filter.schema !== undefined
    ) {
      return true;
    }

    // all else
    return false;
  }
}
