import * as turf from '@turf/turf'

// =====================================================
// SPATIAL OVERLAY ENGINE
// =====================================================

// -----------------------------------------------------
// Geometry checks
// -----------------------------------------------------

function isPolygon(feature) {
  return [
    'Polygon',
    'MultiPolygon'
  ].includes(feature?.geometry?.type)
}

function isPoint(feature) {
  return [
    'Point',
    'MultiPoint'
  ].includes(feature?.geometry?.type)
}

function isLine(feature) {
  return [
    'LineString',
    'MultiLineString'
  ].includes(feature?.geometry?.type)
}

// -----------------------------------------------------
// Read numeric attributes
// -----------------------------------------------------

function getNumericValue(feature, fieldName) {
  const raw = feature?.properties?.[fieldName]

  if (
    raw === null ||
    raw === undefined ||
    raw === ''
  ) {
    return null
  }

  const value = Number(raw)

  return Number.isFinite(value)
    ? value
    : null
}

// -----------------------------------------------------
// Bounding-box intersection
// -----------------------------------------------------

function bboxOverlaps(a, b) {
  return (
    a[0] <= b[2] &&
    a[2] >= b[0] &&
    a[1] <= b[3] &&
    a[3] >= b[1]
  )
}

// =====================================================
// POINT COUNT AND ATTRIBUTE SUM
// =====================================================

function calculatePointIndicator(
  hexagon,
  sourceFeatures,
  fieldName = null
) {
  let result = 0

  for (const feature of sourceFeatures) {
    if (!isPoint(feature)) continue

    const coordinates =
      feature.geometry.type === 'Point'
        ? [feature.geometry.coordinates]
        : feature.geometry.coordinates

    for (const coordinate of coordinates) {
      const point = turf.point(coordinate)

      const inside = turf.booleanPointInPolygon(
        point,
        hexagon,
        {
          ignoreBoundary: true
        }
      )

      if (!inside) continue

      if (fieldName) {
        result += getNumericValue(
          feature,
          fieldName
        ) ?? 0
      } else {
        result++
      }
    }
  }

  return result
}

// =====================================================
// POLYGON ATTRIBUTE ALLOCATION
// =====================================================

function calculatePolygonIndicator(
  hexagon,
  sourceFeatures,
  fieldName,
  operation
) {
  let total = 0

  const hexBBox = turf.bbox(hexagon)

  for (const source of sourceFeatures) {
    if (!isPolygon(source)) continue

    const sourceBBox = turf.bbox(source)

    if (!bboxOverlaps(hexBBox, sourceBBox)) {
      continue
    }

    // Calculate actual intersection geometry
    const intersection = turf.intersect(
      turf.featureCollection([
        hexagon,
        source
      ])
    )

    if (!intersection) continue

    const intersectionArea = turf.area(
      intersection
    )

    // Return intersected area in km²
    if (operation === 'polygon_area') {
      total += intersectionArea / 1_000_000
      continue
    }

    // Area-weighted attribute allocation
    const value = getNumericValue(
      source,
      fieldName
    )

    if (value === null) continue

    const sourceArea = turf.area(source)

    if (sourceArea <= 0) continue

    const allocationRatio =
      intersectionArea / sourceArea

    total += value * allocationRatio
  }

  return total
}

// =====================================================
// ROAD LENGTH WITHIN HEXAGON
// =====================================================

function calculateLineLength(
  hexagon,
  sourceFeatures
) {
  let totalLengthKm = 0

  const hexBBox = turf.bbox(hexagon)

  for (const feature of sourceFeatures) {
    if (!isLine(feature)) continue

    const lineBBox = turf.bbox(feature)

    if (!bboxOverlaps(hexBBox, lineBBox)) {
      continue
    }

    const parts =
      feature.geometry.type === 'LineString'
        ? [feature.geometry.coordinates]
        : feature.geometry.coordinates

    for (const coordinates of parts) {
      if (coordinates.length < 2) continue

      const line = turf.lineString(coordinates)

      // Split road at polygon boundaries
      const split = turf.lineSplit(
        line,
        hexagon
      )

      for (const segment of split.features) {
        const lengthKm = turf.length(
          segment,
          {
            units: 'kilometers'
          }
        )

        if (lengthKm <= 0) continue

        const midpoint = turf.along(
          segment,
          lengthKm / 2,
          {
            units: 'kilometers'
          }
        )

        // Include only segments inside hexagon
        if (
          turf.booleanPointInPolygon(
            midpoint,
            hexagon
          )
        ) {
          totalLengthKm += lengthKm
        }
      }
    }
  }

  return totalLengthKm
}

// =====================================================
// VALIDATE INDICATOR CONFIGURATION
// =====================================================

function validateIndicators(
  hexagons,
  indicators,
  getLayer
) {
  if (
    !hexagons ||
    hexagons.type !== 'FeatureCollection' ||
    !Array.isArray(hexagons.features) ||
    hexagons.features.length === 0
  ) {
    throw new Error(
      'Select a valid H3 analysis grid.'
    )
  }

  if (
    !Array.isArray(indicators) ||
    indicators.length === 0
  ) {
    throw new Error(
      'Add at least one spatial indicator.'
    )
  }

  if (typeof getLayer !== 'function') {
    throw new Error(
      'GIS layer lookup function is unavailable.'
    )
  }

  const outputFields = new Set()

  const supportedOperations = [
    'point_count',
    'point_sum',
    'population',
    'polygon_area',
    'line_length'
  ]

  for (const indicator of indicators) {
    if (!supportedOperations.includes(
      indicator.operation
    )) {
      throw new Error(
        `Unsupported operation: ${indicator.operation}`
      )
    }

    if (
      !indicator.outputField ||
      !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(
        indicator.outputField
      )
    ) {
      throw new Error(
        `Invalid output field: ${indicator.outputField}`
      )
    }

    if (outputFields.has(
      indicator.outputField
    )) {
      throw new Error(
        `Duplicate output field: ${indicator.outputField}`
      )
    }

    outputFields.add(
      indicator.outputField
    )

    // Prevent overwriting original H3 attributes
    const alreadyExists =
      hexagons.features.some(
        (feature) =>
          Object.prototype.hasOwnProperty.call(
            feature.properties || {},
            indicator.outputField
          )
      )

    if (alreadyExists) {
      throw new Error(
        `Output field already exists: ${indicator.outputField}`
      )
    }

    const sourceLayer = getLayer(
      indicator.layerId
    )

    if (!sourceLayer?.geojson?.features) {
      throw new Error(
        `Source GIS layer unavailable: ${indicator.layerId}`
      )
    }

    if (
      ['point_sum', 'population'].includes(
        indicator.operation
      ) &&
      !indicator.field
    ) {
      throw new Error(
        `Select a numeric attribute for ${indicator.outputField}`
      )
    }
  }
}

// =====================================================
// RUN MULTIPLE SPATIAL OVERLAYS
// =====================================================

export function runMultipleOverlays({
  hexagons,
  indicators,
  getLayer
}) {

  // Validate inputs
  validateIndicators(
    hexagons,
    indicators,
    getLayer
  )

  console.log(
    'Starting spatial overlay analysis'
  )

  console.log(
    'H3 cells:',
    hexagons.features.length
  )

  console.log(
    'Indicators:',
    indicators.length
  )

  // Prepare all source datasets
  const preparedIndicators = indicators.map(
    (indicator) => {

      const sourceLayer = getLayer(
        indicator.layerId
      )

      return {
        ...indicator,
        sourceFeatures:
          sourceLayer.geojson.features
      }
    }
  )

  // -----------------------------------------------
  // Process each H3 hexagon
  // -----------------------------------------------

  const resultFeatures = hexagons.features.map(
    (hexagon) => {

      if (!isPolygon(hexagon)) {
        throw new Error(
          'The selected H3 grid contains non-polygon features.'
        )
      }

      const properties = {
        ...(hexagon.properties || {})
      }

      // Process every indicator
      for (const indicator of preparedIndicators) {

        let value = 0

        switch (indicator.operation) {

          // ---------------------------------------
          // POINT COUNT
          // ---------------------------------------

          case 'point_count':

            value = calculatePointIndicator(
              hexagon,
              indicator.sourceFeatures
            )

            break

          // ---------------------------------------
          // POINT ATTRIBUTE SUM
          // ---------------------------------------

          case 'point_sum':

            value = calculatePointIndicator(
              hexagon,
              indicator.sourceFeatures,
              indicator.field
            )

            break

          // ---------------------------------------
          // AREA-WEIGHTED POLYGON ATTRIBUTE
          // ---------------------------------------

          case 'population':

            value = calculatePolygonIndicator(
              hexagon,
              indicator.sourceFeatures,
              indicator.field,
              'population'
            )

            break

          // ---------------------------------------
          // POLYGON INTERSECTION AREA
          // ---------------------------------------

          case 'polygon_area':

            value = calculatePolygonIndicator(
              hexagon,
              indicator.sourceFeatures,
              null,
              'polygon_area'
            )

            break

          // ---------------------------------------
          // LINE LENGTH
          // ---------------------------------------

          case 'line_length':

            value = calculateLineLength(
              hexagon,
              indicator.sourceFeatures
            )

            break

          default:

            throw new Error(
              `Unsupported operation: ${indicator.operation}`
            )
        }

        // Store calculated indicator
        properties[
          indicator.outputField
        ] = value
      }

      // Preserve H3 geometry and ID
      return {
        ...hexagon,
        properties
      }
    }
  )

  console.log(
    'Spatial overlay completed:',
    resultFeatures.length,
    'H3 cells'
  )

  // -----------------------------------------------
  // Return combined H3 dataset
  // -----------------------------------------------

  return {
    type: 'FeatureCollection',
    features: resultFeatures
  }
}