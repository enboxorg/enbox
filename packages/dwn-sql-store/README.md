# DWN SQL Stores

> **Research Preview** — Enbox is under active development. APIs may change without notice.

[![NPM](https://img.shields.io/npm/v/@enbox/dwn-sql-store.svg?style=flat-square&logo=npm&logoColor=FFFFFF&color=FFEC19&santize=true)](https://www.npmjs.com/package/@enbox/dwn-sql-store)
[![Build Status](https://img.shields.io/github/actions/workflow/status/enboxorg/enbox/ci.yml?branch=main&logo=github&label=ci&logoColor=FFFFFF&style=flat-square)](https://github.com/enboxorg/enbox/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://gist.githubusercontent.com/LiranCohen/02d15f39a46173a612a8862ec6d7cfcf/raw/dwn-sql-store.json&style=flat-square)](https://github.com/enboxorg/enbox/actions/workflows/ci.yml)
[![License](https://img.shields.io/npm/l/@enbox/dwn-sql-store.svg?style=flat-square&color=24f2ff&logo=apache&logoColor=FFFFFF&santize=true)](https://github.com/enboxorg/enbox/blob/main/LICENSE)

SQL backed implementations of DWN `MessageStore` and `DataStore`.

- [Supported DBs](#supported-dbs)
- [Installation](#installation)
- [Usage](#usage)
  - [SQLite](#sqlite)
  - [MySQL](#mysql)
  - [PostgreSQL](#postgresql)
  - [S3 Data Store](#s3-data-store)
- [Development](#development)
  - [Prerequisites](#prerequisites)
    - [Bun](#bun)
    - [Docker](#docker)
  - [Running Tests](#running-tests)
  - [Scripts](#scripts)


# Supported DBs
* SQLite ✔️
* MySQL 8.0+ ✔️
* PostgreSQL ✔️

> NOTE:
See [SQL Dialect Variations](./sql-dialect-variations.md) for the list of special handling to support the above SQL variations.

# Installation

```bash
bun add @enbox/dwn-sql-store
```

`DataStoreS3` is published from a separate subpath so SQL-only users do not install
the AWS SDK dependency tree. S3 users must install the optional AWS peers:

```bash
bun add @enbox/dwn-sql-store @aws-sdk/client-s3 @aws-sdk/lib-storage
```

# Usage

## SQLite

```typescript
import { Dwn } from '@enbox/dwn-sdk-js'
import { createBunSqliteDatabase, SqliteDialect, MessageStoreSql, DataStoreSql, ResumableTaskStoreSql } from '@enbox/dwn-sql-store';

const sqliteDialect = new SqliteDialect({
  database: async () => createBunSqliteDatabase('dwn.sqlite'),
});

const messageStore = new MessageStoreSql(sqliteDialect);
const dataStore = new DataStoreSql(sqliteDialect);
const resumableTaskStore = new ResumableTaskStoreSql(sqliteDialect);

const dwn = await Dwn.create({ messageStore, dataStore, resumableTaskStore });
```

## MySQL

MySQL 8.0 or newer is required.

```typescript
import { createPool } from 'mysql2';
import { Dwn } from '@enbox/dwn-sdk-js'
import { MysqlDialect, MessageStoreSql, DataStoreSql, ResumableTaskStoreSql } from '@enbox/dwn-sql-store';

const mysqlDialect = new MysqlDialect({
  pool: async () => createPool({
    host     : 'localhost',
    port     : 3306,
    database : 'dwn',
    user     : 'root',
    password : 'dwn'
  })
});

const messageStore = new MessageStoreSql(mysqlDialect);
const dataStore = new DataStoreSql(mysqlDialect);
const resumableTaskStore = new ResumableTaskStoreSql(mysqlDialect);

const dwn = await Dwn.create({ messageStore, dataStore, resumableTaskStore });
```

## PostgreSQL

NOTE: PostgreSQL requires setting the `LC_COLLATE` and `LC_CTYPE`to `C` during database creation.
examples:

When using `docker` include the following option
```
POSTGRES_INITDB_ARGS='--lc-collate=C --lc-ctype=C'
```

Or when creating the database.
```
CREATE DATABASE dwn_data_store_dev
  WITH ENCODING='UTF8'
  ...
       LC_COLLATE='C'
       LC_CTYPE='C'
  ...

```


```typescript
import pg from 'pg';
import Cursor from 'pg-cursor';

import { Dwn } from '@enbox/dwn-sdk-js'
import { PostgresDialect, MessageStoreSql, DataStoreSql, ResumableTaskStoreSql } from '@enbox/dwn-sql-store';

const postgresDialect = new PostgresDialect({
  pool: async () => new pg.Pool({
    host     : 'localhost',
    port     : 5432,
    database : 'dwn',
    user     : 'root',
    password : 'dwn'
  }),
  cursor: Cursor
});

const messageStore = new MessageStoreSql(postgresDialect);
const dataStore = new DataStoreSql(postgresDialect);
const resumableTaskStore = new ResumableTaskStoreSql(postgresDialect);

const dwn = await Dwn.create({ messageStore, dataStore, resumableTaskStore });
```

## S3 Data Store

```typescript
import { DataStoreS3 } from '@enbox/dwn-sql-store/s3';
```

Use the `/s3` subpath when constructing the S3-backed `DataStore`. The root
`@enbox/dwn-sql-store` entry intentionally does not export `DataStoreS3`.

**Operational notes:**
- Run `runDwnStoreMigrations(db, dialect)` before opening `DataStoreS3`. Existing SQL-only `DataStoreSql` deployments upgrade automatically via `003-s3-object-keys` (`dataRefs.objectKey` remains `NULL`), while `DataStoreS3` requires a fresh S3 database and bucket (`open()` fails fast if any `dataRefs` row has `objectKey IS NULL`).
- Each upload is stored under its own immutable `${dataCid}/${uuid}` key (no cross-record/cross-tenant S3 deduplication; `associate()` shares the record's key across metadata-only updates).
- Schedule `dataStore.retryPendingDeletes()` periodically (and on startup) to drain retired S3 keys queued in `dataPendingDeletes` after transient S3 failures or crashes, monitoring failed deletions and queue depth.
- Live objects and rare abandoned pre-publication uploads (e.g. `SIGKILL` or mid-commit connection drop) share the untagged `${dataCid}/${uuid}` key format — never configure age- or prefix-based bucket expiration on completed objects; reclaim abandoned objects via a quiesced, auditable comparison of S3 bucket inventory against SQL `dataRefs.objectKey` (rechecking SQL before deletion with a recovery window).

# Development

## Prerequisites
### Bun
This project uses [Bun](https://bun.sh) >= 1.0 as its runtime and package manager.

### Docker
Docker is used to spin up a local containerized DBs for testing purposes. Docker from [here](https://docs.docker.com/engine/install/)

## Running Tests
> 💡 Make sure you have all the [prerequisites](#prerequisites)

0. clone the repo and `cd` into the project directory
1. Install all project dependencies by running `bun install`
2. Start docker
   > NOTE: You might need to delete the existing PostgreSQL and MySQL docker containers as well as `dwn.sqlite` file when a breaking change is introduced if you see tests that used to pass is now failing after a `git pull`. You can run `./scripts/delete-databases` to do this.
3. start the test databases using `./scripts/start-databases` (requires Docker)
4. run tests using `bun run test`

## Scripts

| Script              | Description                  |
| ------------------- | ---------------------------- |
| `bun run build`     | compiles TypeScript          |
| `bun run clean`     | deletes compiled JS          |
| `bun run test`      | runs tests                   |
| `bun run lint`      | runs linter                  |
| `bun run lint:fix`  | auto-fix lint issues         |
