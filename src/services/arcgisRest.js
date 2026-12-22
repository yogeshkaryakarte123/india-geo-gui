// =====================================================
// ARCGIS REST MAPSERVER / FEATURESERVER READER
// =====================================================

const MAX_FEATURES = 10000
const PAGE_SIZE = 200

// =====================================================
// DETECT ARCGIS REST LAYER
// =====================================================

export function isArcGISRestLayer(url) {
  try {
    const parsed = new URL(url)

    return /\/(MapServer|FeatureServer)\/\d+\/?$/i.test(
      parsed.pathname
    )
  } catch {
    return false
  }
}

// =====================================================
// ARCGIS REST REQUEST
// =====================================================

async function queryArcGIS(url, params = {}) {
  const endpoint = new URL(url)

  for (const [key, value] of Object.entries(params)) {
    endpoint.searchParams.set(key, String(value))
  }

  const response = await fetch(endpoint.toString())

  if (!response.ok) {
    throw new Error(
      `ArcGIS REST HTTP error: ${response.status}`
    )
  }

  const data = await response.json()

  if (data.error) {
    throw new Error(
      data.error.message ||
      'ArcGIS REST service returned an error.'
    )
  }

  return data
}

// =====================================================
// READ ARCGIS REST FEATURE LAYER
// =====================================================

export async function readArcGISRestLayer(layerUrl) {

  if (!isArcGISRestLayer(layerUrl)) {
    throw new Error(
      'Invalid ArcGIS REST layer URL. Expected /MapServer/0 or /FeatureServer/0.'
    )
  }

  const baseUrl = layerUrl
    .split('?')[0]
    .replace(/\/$/, '')

  console.log('Reading ArcGIS REST layer:', baseUrl)

  // ---------------------------------------------------
  // READ LAYER METADATA
  // ---------------------------------------------------

  const metadata = await queryArcGIS(baseUrl, {
    f: 'json'
  })

  console.log('ArcGIS layer metadata:', metadata)

  if (!metadata.geometryType) {
    throw new Error(
      'This URL does not reference a spatial feature layer.'
    )
  }

  if (!metadata.capabilities?.includes('Query')) {
    throw new Error(
      'This ArcGIS REST layer does not support querying.'
    )
  }

  const pageSize = Math.min(
    metadata.maxRecordCount || PAGE_SIZE,
    PAGE_SIZE
  )

  // ---------------------------------------------------
  // READ FEATURES
  // ---------------------------------------------------

  const allFeatures = []

  let offset = 0
  let moreFeatures = true

  while (
    moreFeatures &&
    allFeatures.length < MAX_FEATURES
  ) {

    const remaining =
      MAX_FEATURES - allFeatures.length

    const count = Math.min(
      pageSize,
      remaining
    )

    console.log(
      `Requesting ArcGIS features: offset=${offset}, count=${count}`
    )

    const result = await queryArcGIS(
      `${baseUrl}/query`,
      {
        where: '1=1',
        outFields: '*',
        returnGeometry: true,
        outSR: 4326,
        resultOffset: offset,
        resultRecordCount: count,
        f: 'geojson'
      }
    )

    const features = result.features || []

    allFeatures.push(...features)

    console.log(
      `Loaded ${allFeatures.length} ArcGIS features`
    )

    if (features.length === 0) {
      moreFeatures = false
    } else {
      offset += features.length

      if (
        features.length < count &&
        !result.exceededTransferLimit
      ) {
        moreFeatures = false
      }
    }
  }

  // ---------------------------------------------------
  // CHECK WHETHER DATASET IS PARTIAL
  // ---------------------------------------------------

  let truncated = false

  if (allFeatures.length >= MAX_FEATURES) {
    truncated = true
  }

  // ---------------------------------------------------
  // RETURN GEOJSON
  // ---------------------------------------------------

  const geojson = {
    type: 'FeatureCollection',
    features: allFeatures
  }

  console.log(
    'ArcGIS REST layer loaded:',
    metadata.name,
    allFeatures.length,
    'features'
  )

  return {
    name: metadata.name || 'ArcGIS REST Layer',
    geojson,
    totalLoaded: allFeatures.length,
    truncated
  }
}