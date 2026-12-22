import * as duckdb from '@duckdb/duckdb-wasm'

// --------------------------------------------------
// DuckDB initialization
// --------------------------------------------------

let database = null
let connection = null
let initializationPromise = null

async function initializeDuckDB() {

  if (database && connection) {
    return { database, connection }
  }

  if (initializationPromise) {
    return initializationPromise
  }

  initializationPromise = (async () => {

    const bundles = duckdb.getJsDelivrBundles()

    const bundle = await duckdb.selectBundle(bundles)

    const workerUrl = URL.createObjectURL(
      new Blob(
        [`importScripts("${bundle.mainWorker}")`],
        { type: 'text/javascript' }
      )
    )

    const worker = new Worker(workerUrl)

    const logger = new duckdb.ConsoleLogger()

    const db = new duckdb.AsyncDuckDB(
      logger,
      worker
    )

    try {

      await db.instantiate(
        bundle.mainModule,
        bundle.pthreadWorker
      )

      const conn = await db.connect()

      // Enable spatial functions
      await conn.query('INSTALL spatial')
      await conn.query('LOAD spatial')

      database = db
      connection = conn

      console.log(
        'DuckDB-Wasm initialized successfully'
      )

      return { database, connection }

    } finally {

      URL.revokeObjectURL(workerUrl)

    }

  })()

  try {

    return await initializationPromise

  } catch (error) {

    initializationPromise = null

    console.error(
      'DuckDB initialization failed:',
      error
    )

    throw error

  }
}


// --------------------------------------------------
// SQL identifier escaping
// --------------------------------------------------

function quoteIdentifier(name) {

  return `"${String(name).replaceAll('"', '""')}"`

}


// --------------------------------------------------
// Identify geometry column
// --------------------------------------------------

function findGeometryColumn(columns) {

  const geometryNames = [
    'geometry',
    'geom',
    'wkb_geometry'
  ]

  // First search by common geometry names
  let geometryColumn = columns.find(
    (column) =>
      geometryNames.includes(
        column.name.toLowerCase()
      )
  )

  // Otherwise search for DuckDB GEOMETRY type
  if (!geometryColumn) {

    geometryColumn = columns.find(
      (column) =>
        column.type.toUpperCase().startsWith(
          'GEOMETRY'
        )
    )

  }

  return geometryColumn

}


// --------------------------------------------------
// Determine geometry conversion expression
// --------------------------------------------------

function getGeometryExpression(geometryColumn) {

  const geometryName = quoteIdentifier(
    geometryColumn.name
  )

  const geometryType =
    geometryColumn.type.toUpperCase()

  // Geometry already decoded by DuckDB
  if (geometryType.startsWith('GEOMETRY')) {

    console.log(
      'Detected native GEOMETRY column'
    )

    return geometryName

  }

  // WKB binary geometry
  if (
    geometryType.includes('BLOB') ||
    geometryType.includes('BYTEA')
  ) {

    console.log(
      'Detected WKB geometry column'
    )

    return `ST_GeomFromWKB(${geometryName})`

  }

  throw new Error(
    `Unsupported geometry column type: ${geometryType}`
  )

}


// --------------------------------------------------
// Convert DuckDB values into JSON-compatible values
// --------------------------------------------------

function normalizeValue(value) {

  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === 'bigint') {
    return value.toString()
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (value instanceof Uint8Array) {
    return `[Binary data: ${value.length} bytes]`
  }

  if (Array.isArray(value)) {
    return value.map(normalizeValue)
  }

  if (typeof value === 'object') {

    const result = {}

    for (const [key, item] of Object.entries(value)) {
      result[key] = normalizeValue(item)
    }

    return result

  }

  return value

}


// --------------------------------------------------
// Read GeoParquet
// --------------------------------------------------

export async function readGeoParquet(input) {

  const { database, connection } =
    await initializeDuckDB()

  // Unique temporary file name
  const fileName =
    `gis_${crypto.randomUUID().replaceAll('-', '')}.parquet`

  console.log(
    'Reading GeoParquet:',
    typeof input === 'string'
      ? input
      : input.name
  )

  // Register local or online file
  if (typeof input === 'string') {

    await database.registerFileURL(
      fileName,
      input
    )

  } else {

    const buffer = new Uint8Array(
      await input.arrayBuffer()
    )

    await database.registerFileBuffer(
      fileName,
      buffer
    )

  }

  try {

    // ----------------------------------------------
    // Read schema
    // ----------------------------------------------

    const schema = await connection.query(`
      DESCRIBE
      SELECT *
      FROM read_parquet('${fileName}')
    `)

    const columns = schema.toArray().map(
      (row) => ({
        name: String(row.column_name),
        type: String(row.column_type)
      })
    )

    console.log(
      'GeoParquet columns:',
      columns
    )

    // ----------------------------------------------
    // Find geometry column
    // ----------------------------------------------

    const geometryColumn =
      findGeometryColumn(columns)

    if (!geometryColumn) {

      throw new Error(
        'No geometry column found in the GeoParquet file.'
      )

    }

    console.log(
      'Geometry column:',
      geometryColumn.name
    )

    console.log(
      'Geometry type:',
      geometryColumn.type
    )

    // ----------------------------------------------
    // Determine geometry conversion
    // ----------------------------------------------

    const geometryName = quoteIdentifier(
      geometryColumn.name
    )

    const geometryExpression =
      getGeometryExpression(geometryColumn)

    // ----------------------------------------------
    // Identify attribute columns
    // ----------------------------------------------

    const attributeColumns = columns.filter(
      (column) =>
        column.name !== geometryColumn.name
    )

    const attributeSQL = attributeColumns
      .map(
        (column) =>
          quoteIdentifier(column.name)
      )
      .join(', ')

    const selectAttributes =
      attributeSQL.length > 0
        ? `${attributeSQL},`
        : ''

    // ----------------------------------------------
    // Query geometry and attributes
    // ----------------------------------------------

    const sql = `
      SELECT
        ${selectAttributes}

        ST_AsGeoJSON(
          ${geometryExpression}
        ) AS geojson_geometry

      FROM read_parquet('${fileName}')

      WHERE ${geometryName} IS NOT NULL

      
    `

    console.log(
      'Executing GeoParquet query'
    )

    const result = await connection.query(sql)

    // ----------------------------------------------
    // Convert records into GeoJSON features
    // ----------------------------------------------

    const features = []

    for (const row of result.toArray()) {

      if (!row.geojson_geometry) {
        continue
      }

      const properties = {}

      for (const column of attributeColumns) {

        properties[column.name] =
          normalizeValue(
            row[column.name]
          )

      }

      let geometry

      try {

        geometry = JSON.parse(
          row.geojson_geometry
        )

      } catch (error) {

        console.warn(
          'Skipping invalid geometry:',
          error
        )

        continue

      }

      features.push({
        type: 'Feature',
        properties,
        geometry
      })

    }

    console.log(
      `Successfully loaded ${features.length} features`
    )

    // ----------------------------------------------
    // Return GeoJSON FeatureCollection
    // ----------------------------------------------

    return {
      type: 'FeatureCollection',
      features
    }

  } catch (error) {

    console.error(
      'GeoParquet reading failed:',
      error
    )

    throw error

  } finally {

    // Remove temporary file registration
    try {

      await database.dropFile(fileName)

    } catch (error) {

      console.warn(
        'Temporary file cleanup failed:',
        error
      )

    }

  }

}