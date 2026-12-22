import * as h3 from 'h3-js'
import * as turf from '@turf/turf'

// ============================================
// CONFIGURATION
// ============================================

const MAX_HEXAGONS = 30000

// ============================================
// FIND H3 RESOLUTION FROM TARGET AREA
// ============================================

export function resolutionFromArea(targetAreaKm2) {

  const target = Number(targetAreaKm2)

  if (!Number.isFinite(target) || target <= 0) {
    throw new Error(
      'Enter a valid area greater than zero.'
    )
  }

  let bestResolution = 0
  let smallestDifference = Infinity

  for (let resolution = 0; resolution <= 15; resolution++) {

    const area = h3.getHexagonAreaAvg(
      resolution,
      'km2'
    )

    const difference = Math.abs(
      Math.log(area / target)
    )

    if (difference < smallestDifference) {
      smallestDifference = difference
      bestResolution = resolution
    }
  }

  return bestResolution
}

// ============================================
// GET AVERAGE H3 CELL AREA
// ============================================

export function getResolutionArea(resolution) {

  return h3.getHexagonAreaAvg(
    Number(resolution),
    'km2'
  )
}

// ============================================
// EXTRACT POLYGON FEATURES
// ============================================

export function getPolygonFeatures(geojson) {

  if (!geojson || !Array.isArray(geojson.features)) {
    return []
  }

  return geojson.features.filter(
    (feature) =>
      feature.geometry &&
      (
        feature.geometry.type === 'Polygon' ||
        feature.geometry.type === 'MultiPolygon'
      )
  )
}

// ============================================
// GET OUTER RECTANGULAR EXTENT
// ============================================

export function getOuterExtent(geojson) {

  const polygons = getPolygonFeatures(geojson)

  if (polygons.length === 0) {
    throw new Error(
      'No polygon features found.'
    )
  }

  const collection = turf.featureCollection(
    polygons
  )

  const bounds = turf.bbox(collection)

  return turf.bboxPolygon(bounds)
}

// ============================================
// CONVERT POLYGON TO H3 CELLS
// ============================================

function polygonGeometryToCells(geometry, resolution) {

  const cellIds = new Set()

  if (!geometry) {
    return []
  }

  // Handle Polygon and MultiPolygon
  const polygons =
    geometry.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry.type === 'MultiPolygon'
        ? geometry.coordinates
        : []

  for (const polygon of polygons) {

    if (!polygon || polygon.length === 0) {
      continue
    }

    // Include all H3 cells overlapping the polygon
    const cells = h3.polygonToCellsExperimental(
      polygon,
      resolution,
      h3.POLYGON_TO_CELLS_FLAGS.containmentOverlapping,
      true
    )

    for (const cellId of cells) {
      cellIds.add(cellId)
    }
  }

  return [...cellIds]
}

// ============================================
// GENERATE H3 HEXAGONS
// ============================================

export function generateH3Hexagons(
  boundary,
  resolution
) {

  const res = Number(resolution)

  // Validate resolution
  if (
    !Number.isInteger(res) ||
    res < 0 ||
    res > 15
  ) {
    throw new Error(
      'H3 resolution must be between 0 and 15.'
    )
  }

  let polygonFeatures = []

  // ------------------------------------------
  // FEATURE COLLECTION
  // ------------------------------------------

  if (boundary?.type === 'FeatureCollection') {

    polygonFeatures = getPolygonFeatures(
      boundary
    )

  }

  // ------------------------------------------
  // SINGLE FEATURE
  // ------------------------------------------

  else if (
    boundary?.type === 'Feature' &&
    [
      'Polygon',
      'MultiPolygon'
    ].includes(boundary.geometry?.type)
  ) {

    polygonFeatures = [boundary]

  }

  // ------------------------------------------
  // GEOMETRY
  // ------------------------------------------

  else if (
    [
      'Polygon',
      'MultiPolygon'
    ].includes(boundary?.type)
  ) {

    polygonFeatures = [
      {
        type: 'Feature',
        properties: {},
        geometry: boundary
      }
    ]

  }

  // Validate polygons
  if (polygonFeatures.length === 0) {
    throw new Error(
      'No valid polygon boundary found.'
    )
  }

  // ==========================================
  // GENERATE CELLS FOR ALL POLYGONS
  // ==========================================

  const allCells = new Set()

  for (const feature of polygonFeatures) {

    const cells = polygonGeometryToCells(
      feature.geometry,
      res
    )

    for (const cellId of cells) {
      allCells.add(cellId)
    }

    // Prevent excessive browser processing
    if (allCells.size > MAX_HEXAGONS) {
      throw new Error(
        `Too many hexagons generated. Maximum allowed: ${MAX_HEXAGONS}. Choose a lower H3 resolution.`
      )
    }

  }

  // ==========================================
  // CONVERT H3 CELLS TO GEOJSON
  // ==========================================

  const features = [...allCells].map(
    (cellId) => {

      const coordinates = h3.cellToBoundary(
        cellId,
        true
      )

      const ring = [...coordinates]

      // Close polygon ring
      if (
        ring[0][0] !== ring[ring.length - 1][0] ||
        ring[0][1] !== ring[ring.length - 1][1]
      ) {
        ring.push([...ring[0]])
      }

      return {
        type: 'Feature',

        properties: {
          h3_id: cellId,
          h3_resolution: res,
          cell_area_km2: h3.cellArea(
            cellId,
            'km2'
          )
        },

        geometry: {
          type: 'Polygon',
          coordinates: [ring]
        }
      }
    }
  )

  // ==========================================
  // RETURN RESULT
  // ==========================================

  console.log(
    'Selected polygons:',
    polygonFeatures.length
  )

  console.log(
    'Unique H3 hexagons:',
    features.length
  )

  return {
    type: 'FeatureCollection',
    features
  }
}