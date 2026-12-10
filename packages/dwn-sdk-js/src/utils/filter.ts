import type { EqualFilter, Filter, FilterValue, KeyValues, OneOfFilter, RangeCriterion, RangeFilter, RangeValue, SubtreeFilter } from '../types/query-types.js';

const SUBTREE_FILTER_PROPERTIES = new Set(['contextId', 'modulePath']);

/** Returns whether the value is a well-formed hierarchical subtree filter. */
export function isSubtreeFilter(filter: FilterValue): filter is SubtreeFilter {
  return typeof filter === 'object' &&
    filter !== null &&
    !Array.isArray(filter) &&
    Object.keys(filter).length === 1 &&
    typeof (filter as Partial<SubtreeFilter>).subtree === 'string';
}

/**
 * Rejects subtree filters for indexes without hierarchical path semantics.
 *
 * @throws {TypeError} If a subtree filter targets an index other than `contextId` or `modulePath`.
 */
export function assertValidSubtreeFilters(filters: Filter[]): void {
  for (const filter of filters) {
    for (const property in filter) {
      if (isSubtreeFilter(filter[property]) && !SUBTREE_FILTER_PROPERTIES.has(property)) {
        throw new TypeError(`SubtreeFilter is not supported for index '${property}'.`);
      }
    }
  }
}

/**
 * A Utility class to help match indexes against filters.
 */
export class FilterUtility {
  /**
   * Matches the given key values against an array of filters, if any of the filters match, returns true.
   *
   * @returns true if any of the filters match.
   */
  static matchAnyFilter(keyValues: KeyValues, orFilters: Filter[]): boolean {
    if (orFilters.length === 0) {
      return true;
    }

    for (const filter of orFilters) {
      // if any of the filters match the indexed values, we return true as it's a match
      if (this.matchFilter(keyValues, filter)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Evaluates the given filter against the indexed values.
   *
   * @param indexedValues the indexed values for an item.
   * @param filter
   * @returns true if all of the filter properties match.
   */
  public static matchFilter(indexedValues: KeyValues, filter: Filter): boolean {

    // we loop through each of the filter properties to check against the indexed values.
    // if any of them do not match we return false.
    for (const filterProperty in filter) {
      const filterValue = filter[filterProperty];
      const indexValue = indexedValues[filterProperty];
      if (indexValue === undefined) {
        return false;
      }

      const matched = Array.isArray(indexValue) ?
        this.matchAnyIndexValue(filterValue, indexValue) :
        this.matchIndexValue(filterValue, indexValue);

      if (!matched) {
        return false;
      }
    }

    return true;
  }

  /**
   * Returns true if any of the index values match the filter.
   *
   * @param filterValue the filter for a particular property.
   * @param indexValues an array of values to match the filter against.
   */
  private static matchAnyIndexValue(filterValue: FilterValue, indexValues: string[] | number[] | boolean[]): boolean {
    for (const indexValue of indexValues) {
      if (this.matchIndexValue(filterValue, indexValue)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Returns true if the filter matches the given index value.
   *
   * @param filterValue the filter for a particular property.
   * @param indexValue a single value to match the filter against.
   */
  private static matchIndexValue(filterValue: FilterValue, indexValue: string | number | boolean) : boolean {
    if (typeof filterValue === 'object') {
      if (Array.isArray(filterValue)) {
        // if `filterValue` is an array, it is a OneOfFilter
        // Support OR matches by querying for each values separately,
        if (this.matchOneOf(filterValue, indexValue)) {
          return true;
        }
      } else if (isSubtreeFilter(filterValue) && this.matchesSubtree(filterValue.subtree, indexValue)) {
        return true;
      } else if (this.isRangeFilter(filterValue) && this.matchRange(filterValue, indexValue as RangeValue)) {
        // `filterValue` is a `RangeFilter`
        // range filters cannot range over booleans
        return true;
      }
    } else if (indexValue === filterValue) {
      // filterValue is an EqualFilter, meaning it is a non-object primitive type
      return true;
    }

    return false;
  }

  /**
   * Evaluates a OneOfFilter given an indexedValue extracted from the index.
   *
   * @param filter An array of EqualFilters. Treated as an OR.
   * @param indexedValue the indexed value being compared.
   * @returns true if any of the given filters match the indexedValue
   */
  private static matchOneOf(filter: OneOfFilter, indexedValue: string | number | boolean): boolean {
    for (const orFilterValue of filter) {
      if (indexedValue === orFilterValue) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates if the given indexedValue is within the range given by the RangeFilter.
   *
   * @returns true if all of the range filter conditions are met.
   */
  private static matchRange(rangeFilter: RangeFilter, indexedValue: string | number): boolean {
    if (typeof indexedValue !== 'string' && typeof indexedValue !== 'number') {
      return false;
    }
    if (rangeFilter.lt !== undefined && (typeof indexedValue !== typeof rangeFilter.lt || indexedValue >= rangeFilter.lt)) {
      return false;
    }
    if (rangeFilter.lte !== undefined && (typeof indexedValue !== typeof rangeFilter.lte || indexedValue > rangeFilter.lte)) {
      return false;
    }
    if (rangeFilter.gt !== undefined && (typeof indexedValue !== typeof rangeFilter.gt || indexedValue <= rangeFilter.gt)) {
      return false;
    }
    if (rangeFilter.gte !== undefined && (typeof indexedValue !== typeof rangeFilter.gte || indexedValue < rangeFilter.gte)) {
      return false;
    }
    return true;
  }

  static isEqualFilter(filter: FilterValue): filter is EqualFilter {
    if (typeof filter !== 'object') {
      return true;
    }
    return false;
  }

  static isRangeFilter(filter: FilterValue): filter is RangeFilter {
    if (typeof filter === 'object' && !Array.isArray(filter)) {
      return 'gt' in filter || 'lt' in filter || 'lte' in filter || 'gte' in filter;
    };
    return false;
  }

  static isOneOfFilter(filter: FilterValue): filter is OneOfFilter {
    if (typeof filter === 'object' && Array.isArray(filter)) {
      return true;
    };
    return false;
  }

  static convertRangeCriterion(inputFilter: RangeCriterion): RangeFilter | undefined {
    let rangeFilter: RangeFilter | undefined;
    if (inputFilter.to !== undefined && inputFilter.from !== undefined) {
      rangeFilter = {
        gte : inputFilter.from,
        lt  : inputFilter.to,
      };
    } else if (inputFilter.to !== undefined) {
      rangeFilter = {
        lt: inputFilter.to,
      };
    } else if (inputFilter.from !== undefined) {
      rangeFilter = {
        gte: inputFilter.from,
      };
    }
    return rangeFilter;
  }

  static constructPrefixFilterAsRangeFilter(prefix: string): RangeFilter {
    return {
      gte : prefix,
      lt  : prefix + '\uffff',
    };
  }

  /**
   * Returns whether a candidate is the selected hierarchical path or one of
   * its proper `/`-delimited descendants.
   */
  static matchesSubtree(subtree: string, candidate: unknown): candidate is string {
    return typeof candidate === 'string' &&
      (candidate === subtree || candidate.startsWith(`${subtree}/`));
  }

}

export class FilterSelector {

  /**
   * Reduce Filter so that it is a filter that can be quickly executed against the DB.
   */
  static reduceFilter(filter: Filter): Filter {
    // if there is only one or no property, we have no way to reduce it further
    const filterProperties = Object.keys(filter);
    if (filterProperties.length <= 1) {
      return filter;
    }

    // else there is are least 2 filter properties, since zero property is not allowed

    const { recordId, attester, parentId, recipient, contextId, author, modulePath, schema, module, ...remainingProperties } = filter;

    if (recordId !== undefined) {
      return { recordId };
    }

    if (attester !== undefined) {
      return { attester };
    }

    if (parentId !== undefined) {
      return { parentId };
    }

    if (recipient !== undefined) {
      return { recipient };
    }

    if (contextId !== undefined) {
      return { contextId };
    }

    if (modulePath !== undefined) {
      return { modulePath };
    }

    if (schema !== undefined) {
      return { schema };
    }

    if (module !== undefined) {
      return { module };
    }

    // else just return whatever property, we can optimize further later
    const remainingPropertyNames = Object.keys(remainingProperties);
    const firstRemainingProperty = remainingPropertyNames[0];
    const singlePropertyFilter: Filter = {};
    singlePropertyFilter[firstRemainingProperty] = filter[firstRemainingProperty];
    return singlePropertyFilter;
  }
}
