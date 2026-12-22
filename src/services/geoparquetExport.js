import * as duckdb from '@duckdb/duckdb-wasm'

// =====================================================
// GEOPARQUET EXPORT SERVICE
// =====================================================

// Escape SQL column names
function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`
}

// Convert JavaScript values to JSON-compatible values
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

// Download a binary file
function downloadFile(buffer, filename) {
  const blob = new Blob(
    [buffer],
    {
      type: 'application/octet-stream'
    }
  )

  const url = URL.createObjectURL(blob)

  const link = document.createElement('a')

  link.href = url
  link.download = filename

  document.body.appendChild(link)
  link.click()
  link.remove()

  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, 1000)
}

// =====================================================
// EXPORT FEATURECOLLECTION TO GEOPARQUET
// =====================================================

export async function exportGeoParquet(geojson) {

  // -----------------------------------------------
  // Validate input
  // -----------------------------------------------

  if (
    !geojson ||
    geojson.type !== 'FeatureCollection' ||
    !Array.isArray(geojson.features) ||
    geojson.features.length === 0
  ) {
    throw new Error(
      'No valid GIS features available for GeoParquet export.'
    )
  }

  console.log(
    `Starting GeoParquet export for ${geojson.features.length} features`
  )

  // -----------------------------------------------
  // Select DuckDB-Wasm bundle
  // -----------------------------------------------

  const bundles = duckdb.getJsDelivrBundles()

  const bundle = await duckdb.selectBundle(bundles)

  // -----------------------------------------------
  // Create DuckDB worker
  // -----------------------------------------------

  const workerUrl = URL.createObjectURL(
    new Blob(
      [
        `importScripts("${bundle.mainWorker}")`
      ],
      {
        type: 'text/javascript'
      }
    )
  )

  const worker = new Worker(workerUrl)

  const logger = new duckdb.ConsoleLogger()

  const db = new duckdb.AsyncDuckDB(
    logger,
    worker
  )

  let connection = null

  const uniqueId = crypto.randomUUID()
    .replaceAll('-', '')

  const inputFile =
    `scored_h3_input_${uniqueId}.json`

  const outputFile =
    `scored_h3_${uniqueId}.parquet`

  try {

    // ---------------------------------------------
    // Initialize DuckDB
    // ---------------------------------------------

    await db.instantiate(
      bundle.mainModule,
      bundle.pthreadWorker
    )

    connection = await db.connect()

    // Enable DuckDB spatial extension
    await connection.query(
      'INSTALL spatial'
    )

    await connection.query(
      'LOAD spatial'
    )

    console.log(
      'DuckDB spatial extension loaded'
    )

    // ---------------------------------------------
    // Prepare GeoJSON feature attributes
    // ---------------------------------------------

    const rows = geojson.features.map(
      (feature) => {

        const properties = {}

        for (const [key, value] of Object.entries(
          feature.properties || {}
        )) {
          properties[key] = normalizeValue(value)
        }

        return {
          ...properties,

          geometry_json: JSON.stringify(
            feature.geometry
          )
        }
      }
    )

    // ---------------------------------------------
    // Register JSON data
    // ---------------------------------------------

    await db.registerFileText(
      inputFile,
      JSON.stringify(rows)
    )

    // ---------------------------------------------
    // Identify attribute columns
    // ---------------------------------------------

    const fieldNames = [
      ...new Set(
        rows.flatMap(
          (row) => Object.keys(row)
        )
      )
    ].filter(
      (field) =>
        field !== 'geometry_json'
    )

    const attributeSQL = fieldNames
      .map(quoteIdentifier)
      .join(', ')

    const selectAttributes =
      attributeSQL.length > 0
        ? `${attributeSQL},`
        : ''

    // ---------------------------------------------
    // Convert geometry and export Parquet
    // ---------------------------------------------

    const sql = `
      COPY (
        SELECT
          ${selectAttributes}

          ST_SetCRS(
            ST_GeomFromGeoJSON(
              geometry_json
            ),
            'EPSG:4326'
          ) AS geometry

        FROM read_json_auto(
          '${inputFile}',
          sample_size = -1
        )
      )

      TO '${outputFile}'

      (
        FORMAT PARQUET,
        COMPRESSION ZSTD
      )
    `

    console.log(
      'Executing GeoParquet export SQL'
    )

    await connection.query(sql)

    // ---------------------------------------------
    // Retrieve generated Parquet file
    // ---------------------------------------------

    const buffer = await db.copyFileToBuffer(
      outputFile
    )

    if (!buffer || buffer.length === 0) {
      throw new Error(
        'GeoParquet export produced an empty file.'
      )
    }

    // ---------------------------------------------
    // Download file
    // ---------------------------------------------

    downloadFile(
      buffer,
      'H3_Suitability_Scores.parquet'
    )

    console.log(
      'GeoParquet export completed successfully'
    )

    return 'H3_Suitability_Scores.parquet'

  } catch (error) {

    console.error(
      'GeoParquet export failed:',
      error
    )

    throw error

  } finally {

    // ---------------------------------------------
    // Close DuckDB connection
    // ---------------------------------------------

    if (connection) {
      try {
        await connection.close()
      } catch (error) {
        console.warn(
          'DuckDB connection cleanup:',
          error
        )
      }
    }

    // ---------------------------------------------
    // Terminate DuckDB
    // ---------------------------------------------

    try {
      await db.terminate()
    } catch (error) {
      console.warn(
        'DuckDB termination:',
        error
      )
    }

    // Release worker URL
    URL.revokeObjectURL(workerUrl)
  }
}