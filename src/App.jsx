import { useEffect, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import shp from 'shpjs'

import { readGeoParquet } from './services/geoparquet'
import { exportGeoParquet } from './services/geoparquetExport'

import {
  isArcGISRestLayer,
  readArcGISRestLayer
} from './services/arcgisRest'

import {
  resolutionFromArea,
  getResolutionArea,
  getOuterExtent,
  getPolygonFeatures,
  generateH3Hexagons
} from './analysis/h3Analysis'

import { runMultipleOverlays } from './analysis/spatialOverlay'
import { calculateWeightedScores } from './analysis/scoring'

import 'maplibre-gl/dist/maplibre-gl.css'
import './App.css'

maplibregl.setWorkerUrl(workerUrl)

// =====================================================
// CONSTANTS
// =====================================================

const COLORS = [
  '#2563eb',
  '#dc2626',
  '#16a34a',
  '#9333ea',
  '#ea580c',
  '#0891b2',
  '#ca8a04',
  '#db2777'
]

const EMPTY_GEOJSON = {
  type: 'FeatureCollection',
  features: []
}

const OPERATIONS = [
  {
    value: 'point_count',
    label: 'Count Points',
    geometry: 'point'
  },
  {
    value: 'point_sum',
    label: 'Sum Point Attribute',
    geometry: 'point'
  },
  {
    value: 'population',
    label: 'Area-Weighted Polygon Attribute',
    geometry: 'polygon'
  },
  {
    value: 'polygon_area',
    label: 'Polygon Intersection Area (km²)',
    geometry: 'polygon'
  },
  {
    value: 'line_length',
    label: 'Line Length (km)',
    geometry: 'line'
  }
]

const SCORE_COLORS = [
  '#b91c1c',
  '#ea580c',
  '#facc15',
  '#86efac',
  '#16a34a',
  '#166534'
]

// =====================================================
// GENERAL UTILITIES
// =====================================================

function createId() {
  return crypto.randomUUID()
}

function createLayerId() {
  return `gis-${createId()}`
}

function escapeHTML(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

function normalizeGeoJSON(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid GeoJSON data.')
  }

  if (data.type === 'FeatureCollection') {
    if (!Array.isArray(data.features)) {
      throw new Error('Invalid FeatureCollection.')
    }

    return data
  }

  if (data.type === 'Feature') {
    return {
      type: 'FeatureCollection',
      features: [data]
    }
  }

  const geometryTypes = [
    'Point',
    'MultiPoint',
    'LineString',
    'MultiLineString',
    'Polygon',
    'MultiPolygon',
    'GeometryCollection'
  ]

  if (geometryTypes.includes(data.type)) {
    return {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: data
        }
      ]
    }
  }

  throw new Error('Unsupported GeoJSON format.')
}

function getFileExtension(fileName) {
  return fileName
    .split('?')[0]
    .split('#')[0]
    .split('.')
    .pop()
    .toLowerCase()
}

function getGeometryCategory(feature) {
  const type = feature?.geometry?.type

  if (['Point', 'MultiPoint'].includes(type)) {
    return 'point'
  }

  if (['LineString', 'MultiLineString'].includes(type)) {
    return 'line'
  }

  if (['Polygon', 'MultiPolygon'].includes(type)) {
    return 'polygon'
  }

  return 'unknown'
}

function getLayerGeometryCategories(geojson) {
  return [
    ...new Set(
      (geojson?.features || [])
        .map(getGeometryCategory)
        .filter((type) => type !== 'unknown')
    )
  ]
}

function getNumericFields(geojson) {
  const fields = new Set()

  for (const feature of geojson?.features || []) {
    for (const [key, value] of Object.entries(
      feature.properties || {}
    )) {
      if (
        value !== null &&
        value !== undefined &&
        value !== '' &&
        typeof value !== 'boolean' &&
        Number.isFinite(Number(value))
      ) {
        fields.add(key)
      }
    }
  }

  return [...fields]
}

// =====================================================
// GIS FILE READER
// =====================================================

async function readGISFile(input, fileName) {

  // -----------------------------------------------
  // ARCGIS REST SERVICE
  // -----------------------------------------------

  if (
    typeof input === 'string' &&
    isArcGISRestLayer(input)
  ) {
    const result = await readArcGISRestLayer(input)

    return {
      geojson: normalizeGeoJSON(result.geojson),
      name: result.name,
      sourceType: 'arcgis-rest',
      truncated: result.truncated,
      totalLoaded: result.totalLoaded
    }
  }

  const extension = getFileExtension(fileName)

  // -----------------------------------------------
  // GEOJSON
  // -----------------------------------------------

  if (['json', 'geojson'].includes(extension)) {
    let data

    if (typeof input === 'string') {
      const response = await fetch(input)

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }

      data = await response.json()
    } else {
      data = JSON.parse(await input.text())
    }

    return {
      geojson: normalizeGeoJSON(data),
      name: fileName,
      sourceType: 'geojson',
      truncated: false
    }
  }

  // -----------------------------------------------
  // SHAPEFILE ZIP
  // -----------------------------------------------

  if (extension === 'zip') {
    let buffer

    if (typeof input === 'string') {
      const response = await fetch(input)

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }

      buffer = await response.arrayBuffer()
    } else {
      buffer = await input.arrayBuffer()
    }

    const result = await shp(buffer)

    const collections = Array.isArray(result)
      ? result
      : [result]

    const geojson = {
      type: 'FeatureCollection',
      features: collections.flatMap(
        (collection) =>
          normalizeGeoJSON(collection).features
      )
    }

    return {
      geojson,
      name: fileName,
      sourceType: 'shapefile',
      truncated: false
    }
  }

  // -----------------------------------------------
  // GEOPARQUET
  // -----------------------------------------------

  if (
    extension === 'parquet' ||
    extension === 'geoparquet'
  ) {
    const geojson = await readGeoParquet(input)

    return {
      geojson: normalizeGeoJSON(geojson),
      name: fileName,
      sourceType: 'geoparquet',
      truncated: false
    }
  }

  throw new Error(
    'Unsupported source. Use GeoJSON, ZIP, GeoParquet or an ArcGIS REST layer URL.'
  )
}

// =====================================================
// MAP EXTENT
// =====================================================

function collectCoordinates(geometry, output = []) {
  if (!geometry) return output

  if (geometry.type === 'GeometryCollection') {
    for (const item of geometry.geometries || []) {
      collectCoordinates(item, output)
    }

    return output
  }

  function walk(value) {
    if (!Array.isArray(value)) return

    if (
      typeof value[0] === 'number' &&
      typeof value[1] === 'number'
    ) {
      const lng = value[0]
      const lat = value[1]

      if (
        Number.isFinite(lng) &&
        Number.isFinite(lat) &&
        lng >= -180 &&
        lng <= 180 &&
        lat >= -90 &&
        lat <= 90
      ) {
        output.push([lng, lat])
      }

      return
    }

    value.forEach(walk)
  }

  walk(geometry.coordinates)

  return output
}

function getGeoJSONBounds(geojson) {
  const coordinates = []

  for (const feature of geojson.features || []) {
    collectCoordinates(feature.geometry, coordinates)
  }

  if (!coordinates.length) return null

  const bounds = new maplibregl.LngLatBounds(
    coordinates[0],
    coordinates[0]
  )

  coordinates.forEach((coordinate) => {
    bounds.extend(coordinate)
  })

  return bounds
}

// =====================================================
// ATTRIBUTE POPUP
// =====================================================

function formatAttributes(properties, layerName) {
  const rows = Object.entries(properties || {})
    .filter(([key]) => key !== '__source_index')
    .map(([key, value]) => {
      const displayValue =
        typeof value === 'object'
          ? JSON.stringify(value)
          : value

      return `
        <tr>
          <th>${escapeHTML(key)}</th>
          <td>${escapeHTML(displayValue)}</td>
        </tr>
      `
    })
    .join('')

  return `
    <div class="attribute-popup">
      <h3>${escapeHTML(layerName)}</h3>
      ${
        rows
          ? `<table>${rows}</table>`
          : '<p>No attributes available.</p>'
      }
    </div>
  `
}

// =====================================================
// GRADUATED COLOUR EXPRESSION
// =====================================================

function createGraduatedExpression() {
  return [
    'interpolate',
    ['linear'],
    [
      'coalesce',
      ['to-number', ['get', 'suitability_score']],
      0
    ],
    0, SCORE_COLORS[0],
    20, SCORE_COLORS[1],
    40, SCORE_COLORS[2],
    60, SCORE_COLORS[3],
    80, SCORE_COLORS[4],
    100, SCORE_COLORS[5]
  ]
}

// =====================================================
// MAIN APPLICATION
// =====================================================

function App() {

  // ---------------------------------------------------
  // MAP REFERENCES
  // ---------------------------------------------------

  const mapContainer = useRef(null)
  const mapRef = useRef(null)
  const fileInputRef = useRef(null)

  const layerStore = useRef(new Map())

  // ---------------------------------------------------
  // DATA MANAGER
  // ---------------------------------------------------

  const [layers, setLayers] = useState([])
  const [onlineUrl, setOnlineUrl] = useState('')
  const [mapReady, setMapReady] = useState(false)
  const [busy, setBusy] = useState(false)

  const [status, setStatus] = useState(
    'Initializing GIS map...'
  )

  // ---------------------------------------------------
  // H3 GENERATOR
  // ---------------------------------------------------

  const [boundaryMethod, setBoundaryMethod] =
    useState('selected')

  const [boundaryLayerId, setBoundaryLayerId] =
    useState('')

  const [resolutionMode, setResolutionMode] =
    useState('resolution')

  const [resolution, setResolution] =
    useState(8)

  const [targetArea, setTargetArea] =
    useState('1')

  const [selectedIndices, setSelectedIndices] =
    useState([])

  const [drawing, setDrawing] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [drawnPolygon, setDrawnPolygon] = useState(null)

  const modeRef = useRef('normal')
  const boundaryLayerRef = useRef('')
  const selectedRef = useRef([])
  const verticesRef = useRef([])

  // ---------------------------------------------------
  // SPATIAL OVERLAY AND SCORING
  // ---------------------------------------------------

  const [gridId, setGridId] = useState('')
  const [indicators, setIndicators] = useState([])
  const [analysisId, setAnalysisId] = useState('')
  const [scoring, setScoring] = useState([])
  const [scoreId, setScoreId] = useState('')

  // ===================================================
  // MAP INITIALIZATION
  // ===================================================

  useEffect(() => {
    if (!mapContainer.current || mapRef.current) {
      return
    }

    const map = new maplibregl.Map({
      container: mapContainer.current,

      style: {
        version: 8,

        sources: {
          imagery: {
            type: 'raster',
            tiles: [
              'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
            ],
            tileSize: 256,
            attribution: '© Esri and its data providers'
          }
        },

        layers: [
          {
            id: 'arcgis-imagery',
            type: 'raster',
            source: 'imagery'
          }
        ]
      },

      center: [78.9629, 20.5937],
      zoom: 4
    })

    mapRef.current = map

    map.addControl(
      new maplibregl.NavigationControl(),
      'top-right'
    )

    map.addControl(
      new maplibregl.ScaleControl(),
      'bottom-right'
    )

    map.on('load', () => {

      // Selected polygon highlighting
      map.addSource('selected-polygons', {
        type: 'geojson',
        data: EMPTY_GEOJSON
      })

      map.addLayer({
        id: 'selected-polygons-fill',
        type: 'fill',
        source: 'selected-polygons',
        paint: {
          'fill-color': '#ffff00',
          'fill-opacity': 0.3
        }
      })

      map.addLayer({
        id: 'selected-polygons-outline',
        type: 'line',
        source: 'selected-polygons',
        paint: {
          'line-color': '#ffff00',
          'line-width': 3
        }
      })

      // Drawing preview
      map.addSource('drawing-preview', {
        type: 'geojson',
        data: EMPTY_GEOJSON
      })

      map.addLayer({
        id: 'drawing-preview-line',
        type: 'line',
        source: 'drawing-preview',
        paint: {
          'line-color': '#facc15',
          'line-width': 3
        }
      })

      map.addLayer({
        id: 'drawing-preview-points',
        type: 'circle',
        source: 'drawing-preview',
        paint: {
          'circle-color': '#facc15',
          'circle-radius': 5,
          'circle-stroke-color': '#111827',
          'circle-stroke-width': 1
        }
      })

      setMapReady(true)

      setStatus(
        'Map ready. Upload GIS data or load an ArcGIS REST layer.'
      )
    })

    map.on('error', (event) => {
      console.error('MapLibre error:', event.error)
    })

    // Map click handler
    map.on('click', (event) => {

      if (modeRef.current === 'draw') {
        verticesRef.current.push([
          event.lngLat.lng,
          event.lngLat.lat
        ])

        updateDrawingPreview(map)

        setStatus(
          `${verticesRef.current.length} vertices added.`
        )

        return
      }

      if (modeRef.current !== 'select') {
        return
      }

      const sourceLayer =
        layerStore.current.get(
          boundaryLayerRef.current
        )

      if (!sourceLayer || !sourceLayer.visible) {
        return
      }

      const fillId = `${sourceLayer.id}-fill`

      if (!map.getLayer(fillId)) return

      const hits = map.queryRenderedFeatures(
        event.point,
        { layers: [fillId] }
      )

      if (!hits.length) {
        setStatus(
          'No polygon found. Click inside a polygon.'
        )
        return
      }

      const index = Number(
        hits[0].properties?.__source_index
      )

      if (!Number.isInteger(index)) return

      const feature =
        sourceLayer.geojson.features[index]

      if (
        !['Polygon', 'MultiPolygon'].includes(
          feature?.geometry?.type
        )
      ) {
        return
      }

      const current = selectedRef.current

      const updated = current.includes(index)
        ? current.filter((i) => i !== index)
        : [...current, index]

      selectedRef.current = updated
      setSelectedIndices(updated)

      map.getSource('selected-polygons')?.setData({
        type: 'FeatureCollection',
        features: updated.map(
          (i) => sourceLayer.geojson.features[i]
        )
      })

      setStatus(
        `${updated.length} polygon(s) selected.`
      )
    })

    return () => {
      map.remove()
      mapRef.current = null
    }
  }, [])

  // ===================================================
  // DRAWING PREVIEW
  // ===================================================

  function updateDrawingPreview(
    map = mapRef.current
  ) {
    if (!map) return

    const source = map.getSource('drawing-preview')

    if (!source) return

    const vertices = verticesRef.current

    const features = vertices.map((coordinate) => ({
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Point',
        coordinates: coordinate
      }
    }))

    if (vertices.length >= 2) {
      features.push({
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: vertices
        }
      })
    }

    source.setData({
      type: 'FeatureCollection',
      features
    })
  }

  // ===================================================
  // ADD GIS LAYER
  // ===================================================

  function addLayer(
    geojson,
    name,
    graduated = false,
    metadata = {}
  ) {
    const map = mapRef.current

    if (!map?.isStyleLoaded()) {
      throw new Error('Map is not ready.')
    }

    if (!geojson?.features?.length) {
      throw new Error(
        'The dataset contains no features.'
      )
    }

    const id = createLayerId()

    const color =
      COLORS[layerStore.current.size % COLORS.length]

    const layer = {
      id,
      name,
      geojson,
      color,
      visible: true,
      graduated,
      sourceType: metadata.sourceType || 'generated',
      truncated: metadata.truncated || false
    }

    const displayData = {
      type: 'FeatureCollection',

      features: geojson.features.map(
        (feature, index) => ({
          ...feature,

          properties: {
            ...(feature.properties || {}),
            __source_index: index
          }
        })
      )
    }

    map.addSource(id, {
      type: 'geojson',
      data: displayData
    })

    map.addLayer({
      id: `${id}-fill`,
      type: 'fill',
      source: id,

      filter: [
        '==',
        ['geometry-type'],
        'Polygon'
      ],

      paint: {
        'fill-color': graduated
          ? createGraduatedExpression()
          : color,

        'fill-opacity': graduated ? 0.75 : 0.35
      }
    })

    map.addLayer({
      id: `${id}-line`,
      type: 'line',
      source: id,

      filter: [
        'any',
        ['==', ['geometry-type'], 'Polygon'],
        ['==', ['geometry-type'], 'LineString']
      ],

      paint: {
        'line-color': graduated
          ? '#334155'
          : color,

        'line-width': 1.5
      }
    })

    map.addLayer({
      id: `${id}-point`,
      type: 'circle',
      source: id,

      filter: [
        '==',
        ['geometry-type'],
        'Point'
      ],

      paint: {
        'circle-color': color,
        'circle-radius': 6,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1
      }
    })

    // Attribute popups
    for (const suffix of ['fill', 'line', 'point']) {
      const mapLayerId = `${id}-${suffix}`

      map.on('click', mapLayerId, (event) => {
        if (modeRef.current !== 'normal') return

        const feature = event.features?.[0]
        if (!feature) return

        new maplibregl.Popup({
          maxWidth: '450px'
        })
          .setLngLat(event.lngLat)
          .setHTML(
            formatAttributes(
              feature.properties,
              name
            )
          )
          .addTo(map)
      })
    }

    layerStore.current.set(id, layer)

    setLayers((previous) => [
      ...previous,
      layer
    ])

    zoomToLayerData(geojson)

    return layer
  }

  // ===================================================
  // ZOOM
  // ===================================================

  function zoomToLayerData(geojson) {
    const bounds = getGeoJSONBounds(geojson)

    if (!bounds || !mapRef.current) return

    const sw = bounds.getSouthWest()
    const ne = bounds.getNorthEast()

    if (
      sw.lng === ne.lng &&
      sw.lat === ne.lat
    ) {
      mapRef.current.flyTo({
        center: [sw.lng, sw.lat],
        zoom: 12
      })
    } else {
      mapRef.current.fitBounds(bounds, {
        padding: 50,
        maxZoom: 14
      })
    }
  }

  function zoomLayer(id) {
    const layer = layerStore.current.get(id)

    if (layer) {
      zoomToLayerData(layer.geojson)
    }
  }

  // ===================================================
  // LOCAL FILE UPLOAD
  // ===================================================

  async function handleFileUpload(event) {
    const files = Array.from(
      event.target.files || []
    )

    setBusy(true)

    let loaded = 0
    const errors = []

    try {
      for (const file of files) {
        try {
          setStatus(`Loading ${file.name}...`)

          const result = await readGISFile(
            file,
            file.name
          )

          addLayer(
            result.geojson,
            result.name,
            false,
            result
          )

          loaded++
        } catch (error) {
          console.error(error)

          errors.push(
            `${file.name}: ${error.message}`
          )
        }
      }

      setStatus(
        errors.length
          ? `${loaded} loaded. Errors: ${errors.join('; ')}`
          : `${loaded} GIS file(s) loaded successfully.`
      )
    } finally {
      setBusy(false)
      event.target.value = ''
    }
  }

  // ===================================================
  // ONLINE GIS / ARCGIS REST LOADING
  // ===================================================

  async function handleOnlineFile() {
    let url

    try {
      url = new URL(onlineUrl.trim())

      if (
        !['http:', 'https:'].includes(url.protocol)
      ) {
        throw new Error('Invalid URL protocol.')
      }
    } catch {
      setStatus('Enter a valid HTTP or HTTPS URL.')
      return
    }

    setBusy(true)

    try {
      const fileName = decodeURIComponent(
        url.pathname.split('/').pop()
      ) || 'Online GIS Layer'

      const arcgisService = isArcGISRestLayer(
        url.href
      )

      setStatus(
        arcgisService
          ? 'Querying ArcGIS REST feature layer...'
          : `Loading ${fileName}...`
      )

      const result = await readGISFile(
        url.href,
        fileName
      )

      addLayer(
        result.geojson,
        result.name,
        false,
        result
      )

      if (result.truncated) {
        setStatus(
          `${result.name}: ${result.totalLoaded} features loaded. Warning: This is a partial dataset.`
        )
      } else {
        setStatus(
          `${result.name}: ${result.geojson.features.length} features loaded successfully.`
        )
      }

      setOnlineUrl('')
    } catch (error) {
      console.error(error)

      setStatus(
        `Online loading failed: ${error.message}`
      )
    } finally {
      setBusy(false)
    }
  }

  // ===================================================
  // LAYER VISIBILITY
  // ===================================================

  function toggleLayer(id) {
    const layer = layerStore.current.get(id)

    if (!layer) return

    const visible = !layer.visible
    layer.visible = visible

    for (const suffix of ['fill', 'line', 'point']) {
      const mapId = `${id}-${suffix}`

      if (mapRef.current.getLayer(mapId)) {
        mapRef.current.setLayoutProperty(
          mapId,
          'visibility',
          visible ? 'visible' : 'none'
        )
      }
    }

    setLayers((previous) =>
      previous.map((item) =>
        item.id === id
          ? { ...item, visible }
          : item
      )
    )

    if (!visible && boundaryLayerRef.current === id) {
      resetBoundary()
    }
  }

  // ===================================================
  // LAYER COLOUR
  // ===================================================

  function changeLayerColor(id, color) {
    const layer = layerStore.current.get(id)

    if (!layer) return

    layer.color = color
    layer.graduated = false

    const map = mapRef.current

    const properties = [
      ['fill', 'fill-color'],
      ['line', 'line-color'],
      ['point', 'circle-color']
    ]

    for (const [suffix, property] of properties) {
      const mapId = `${id}-${suffix}`

      if (map.getLayer(mapId)) {
        map.setPaintProperty(
          mapId,
          property,
          color
        )
      }
    }

    setLayers((previous) =>
      previous.map((item) =>
        item.id === id
          ? { ...item, color, graduated: false }
          : item
      )
    )
  }

  // ===================================================
  // REMOVE LAYER
  // ===================================================

  function removeLayer(id) {
    const map = mapRef.current

    for (const suffix of ['fill', 'line', 'point']) {
      const mapId = `${id}-${suffix}`

      if (map.getLayer(mapId)) {
        map.removeLayer(mapId)
      }
    }

    if (map.getSource(id)) {
      map.removeSource(id)
    }

    layerStore.current.delete(id)

    setLayers((previous) =>
      previous.filter((item) => item.id !== id)
    )

    if (boundaryLayerRef.current === id) {
      resetBoundary()
    }

    if (gridId === id) {
      setGridId('')
      setAnalysisId('')
      setScoreId('')
    }

    if (analysisId === id) {
      setAnalysisId('')
      setScoreId('')
    }

    if (scoreId === id) {
      setScoreId('')
    }

    setStatus('GIS layer removed.')
  }

  // ===================================================
  // RESET H3 BOUNDARY
  // ===================================================

  function resetBoundary() {
    modeRef.current = 'normal'
    boundaryLayerRef.current = ''

    selectedRef.current = []
    verticesRef.current = []

    setBoundaryLayerId('')
    setSelectedIndices([])
    setSelecting(false)
    setDrawing(false)
    setDrawnPolygon(null)

    mapRef.current
      ?.getSource('selected-polygons')
      ?.setData(EMPTY_GEOJSON)

    mapRef.current
      ?.getSource('drawing-preview')
      ?.setData(EMPTY_GEOJSON)

    if (mapRef.current) {
      mapRef.current.getCanvas().style.cursor = ''
    }
  }

  // ===================================================
  // POLYGON SELECTION
  // ===================================================

  function startSelection() {
    const layer =
      layerStore.current.get(boundaryLayerId)

    if (!layer) {
      setStatus('Select a polygon layer first.')
      return
    }

    if (!layer.visible) {
      setStatus('Make the polygon layer visible first.')
      return
    }

    boundaryLayerRef.current = boundaryLayerId
    modeRef.current = 'select'

    setSelecting(true)

    mapRef.current.getCanvas().style.cursor =
      'crosshair'

    setStatus(
      'Click polygons to select or deselect them.'
    )
  }

  function finishSelection() {
    modeRef.current = 'normal'
    setSelecting(false)

    mapRef.current.getCanvas().style.cursor = ''

    setStatus(
      `${selectedRef.current.length} polygon(s) selected.`
    )
  }

  function clearSelection() {
    selectedRef.current = []
    setSelectedIndices([])

    mapRef.current
      ?.getSource('selected-polygons')
      ?.setData(EMPTY_GEOJSON)

    setStatus('Polygon selection cleared.')
  }

  // ===================================================
  // DRAW POLYGON
  // ===================================================

  function startDrawing() {
    resetBoundary()

    modeRef.current = 'draw'
    verticesRef.current = []

    setDrawing(true)

    mapRef.current.getCanvas().style.cursor =
      'crosshair'

    setStatus(
      'Click the map to add at least three vertices.'
    )
  }

  function finishDrawing() {
    const vertices = verticesRef.current

    if (vertices.length < 3) {
      setStatus('At least three vertices are required.')
      return
    }

    const polygon = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            ...vertices,
            [...vertices[0]]
          ]
        ]
      }
    }

    setDrawnPolygon(polygon)
    setDrawing(false)

    modeRef.current = 'normal'

    mapRef.current.getCanvas().style.cursor = ''

    mapRef.current
      .getSource('drawing-preview')
      ?.setData({
        type: 'FeatureCollection',
        features: [polygon]
      })

    setStatus('Analysis polygon created.')
  }

  // ===================================================
  // AVAILABLE POLYGON AND H3 LAYERS
  // ===================================================

  const polygonLayers = layers.filter(
    (layer) =>
      getPolygonFeatures(layer.geojson).length > 0
  )

  const h3Layers = layers.filter(
    (layer) =>
      layer.geojson.features.length > 0 &&
      layer.geojson.features.every(
        (feature) =>
          typeof feature.properties?.h3_id === 'string' &&
          feature.geometry?.type === 'Polygon'
      )
  )

  // ===================================================
  // H3 RESOLUTION
  // ===================================================

  let selectedResolution = Number(resolution)
  let resolutionError = ''

  try {
    if (resolutionMode === 'area') {
      selectedResolution =
        resolutionFromArea(targetArea)
    }
  } catch (error) {
    selectedResolution = null
    resolutionError = error.message
  }

  // ===================================================
  // H3 BOUNDARY VALIDATION
  // ===================================================

  const boundaryReady =
    boundaryMethod === 'draw'
      ? Boolean(drawnPolygon && !drawing)
      : boundaryMethod === 'selected'
        ? (
            selectedIndices.length > 0 &&
            !selecting &&
            Boolean(boundaryLayerId)
          )
        : Boolean(boundaryLayerId)

  // ===================================================
  // GENERATE H3 HEXAGONS
  // ===================================================

  function handleGenerateHexagons() {
    try {
      if (!boundaryReady) {
        throw new Error(
          'Complete the selected boundary method.'
        )
      }

      if (selectedResolution === null) {
        throw new Error('Select a valid H3 resolution.')
      }

      let boundary

      if (boundaryMethod === 'draw') {
        boundary = drawnPolygon
      } else {
        const layer =
          layerStore.current.get(boundaryLayerId)

        if (!layer) {
          throw new Error('Polygon layer unavailable.')
        }

        if (boundaryMethod === 'selected') {
          boundary = {
            type: 'FeatureCollection',
            features: selectedRef.current.map(
              (index) =>
                layer.geojson.features[index]
            )
          }
        } else if (boundaryMethod === 'layer') {
          boundary = {
            type: 'FeatureCollection',
            features: getPolygonFeatures(
              layer.geojson
            )
          }
        } else {
          boundary = getOuterExtent(
            layer.geojson
          )
        }
      }

      const result = generateH3Hexagons(
        boundary,
        selectedResolution
      )

      if (!result.features.length) {
        throw new Error('No H3 cells generated.')
      }

      addLayer(
        result,
        `H3_Resolution_${selectedResolution}`
      )

      setStatus(
        `${result.features.length} H3 cells generated.`
      )
    } catch (error) {
      console.error(error)

      setStatus(
        `H3 generation failed: ${error.message}`
      )
    }
  }

  // ===================================================
  // MULTI-LAYER INDICATOR MANAGEMENT
  // ===================================================

  function addIndicator() {
    setIndicators((previous) => [
      ...previous,
      {
        id: createId(),
        layerId: '',
        operation: 'point_count',
        field: '',
        outputField: `indicator_${createId().slice(0, 6)}`,
        weight: 1,
        direction: 'positive'
      }
    ])
  }

  function updateIndicator(id, patch) {
    setIndicators((previous) =>
      previous.map((indicator) =>
        indicator.id === id
          ? { ...indicator, ...patch }
          : indicator
      )
    )
  }

  function removeIndicator(id) {
    setIndicators((previous) =>
      previous.filter(
        (indicator) => indicator.id !== id
      )
    )
  }

  // ===================================================
  // RUN MULTIPLE SPATIAL OVERLAYS
  // ===================================================

  function handleRunOverlays() {
    try {
      const grid = layerStore.current.get(gridId)

      if (!grid) {
        throw new Error('Select an H3 analysis grid.')
      }

      if (!indicators.length) {
        throw new Error('Add at least one indicator.')
      }

      // Prevent incomplete online datasets being used
      // without explicit awareness.
      const truncatedSources = indicators
        .map((indicator) =>
          layerStore.current.get(indicator.layerId)
        )
        .filter((layer) => layer?.truncated)

      if (truncatedSources.length) {
        throw new Error(
          'One or more ArcGIS REST layers are partially loaded. Use a complete or spatially filtered dataset before running this analysis.'
        )
      }

      for (const indicator of indicators) {
        const sourceLayer =
          layerStore.current.get(indicator.layerId)

        if (!sourceLayer) {
          throw new Error(
            'Select a valid source layer for every indicator.'
          )
        }

        if (!indicator.outputField.trim()) {
          throw new Error(
            'Every indicator requires an output field name.'
          )
        }

        if (
          ['point_sum', 'population'].includes(
            indicator.operation
          ) &&
          !indicator.field
        ) {
          throw new Error(
            `Select an attribute for ${indicator.outputField}.`
          )
        }
      }

      setStatus('Running spatial overlays...')

      const result = runMultipleOverlays({
        hexagons: grid.geojson,
        indicators,
        getLayer: (id) =>
          layerStore.current.get(id)
      })

      const resultLayer = addLayer(
        result,
        'H3_Overlay_Results'
      )

      setAnalysisId(resultLayer.id)
      setScoreId('')

      setScoring(
        indicators.map((indicator) => ({
          field: indicator.outputField,
          weight: indicator.weight,
          direction: indicator.direction
        }))
      )

      setStatus(
        `Spatial overlay completed for ${result.features.length} H3 cells.`
      )
    } catch (error) {
      console.error(error)

      setStatus(
        `Spatial overlay failed: ${error.message}`
      )
    }
  }

  // ===================================================
  // SCORING CONFIGURATION
  // ===================================================

  function updateScore(index, patch) {
    setScoring((previous) =>
      previous.map((item, i) =>
        i === index
          ? { ...item, ...patch }
          : item
      )
    )
  }

  // ===================================================
  // CALCULATE SUITABILITY SCORES
  // ===================================================

  function handleCalculateScores() {
    try {
      const analysisLayer =
        layerStore.current.get(analysisId)

      if (!analysisLayer) {
        throw new Error(
          'Run spatial overlays before scoring.'
        )
      }

      if (!scoring.length) {
        throw new Error(
          'No scoring indicators configured.'
        )
      }

      const result = calculateWeightedScores(
        analysisLayer.geojson,
        scoring
      )

      const scoredLayer = addLayer(
        result,
        'H3_Suitability_Scores',
        true
      )

      setScoreId(scoredLayer.id)

      setStatus(
        `Suitability scores calculated for ${result.features.length} H3 cells.`
      )
    } catch (error) {
      console.error(error)

      setStatus(
        `Scoring failed: ${error.message}`
      )
    }
  }

  // ===================================================
  // EXPORT GEOPARQUET
  // ===================================================

  async function handleExportScores() {
    const scoredLayer =
      layerStore.current.get(scoreId)

    if (!scoredLayer) {
      setStatus('Calculate suitability scores first.')
      return
    }

    setBusy(true)

    try {
      await exportGeoParquet(
        scoredLayer.geojson
      )

      setStatus(
        'Scored H3 GeoParquet exported successfully.'
      )
    } catch (error) {
      console.error(error)

      setStatus(
        `GeoParquet export failed: ${error.message}`
      )
    } finally {
      setBusy(false)
    }
  }

  // ===================================================
  // CURRENT ANALYSIS RESULTS
  // ===================================================

  const analysisLayer =
    layerStore.current.get(analysisId)

  const scoredLayer =
    layerStore.current.get(scoreId)

  // ===================================================
  // USER INTERFACE
  // ===================================================

  return (
    <div className="app">

      <header className="header">
        <h2>Web GIS Analysis Platform</h2>
        <span>MapLibre | DuckDB | H3</span>
      </header>

      <div className="workspace">

        <aside className="sidebar">

          {/* ======================================= */}
          {/* GIS DATA MANAGER */}
          {/* ======================================= */}

          <h3>GIS Data Manager</h3>

          <input
            ref={fileInputRef}
            type="file"
            accept=".geojson,.json,.zip,.parquet,.geoparquet"
            multiple
            hidden
            onChange={handleFileUpload}
          />

          <button
            type="button"
            className="upload-button"
            disabled={!mapReady || busy}
            onClick={() =>
              fileInputRef.current?.click()
            }
          >
            {busy
              ? 'Processing...'
              : '+ Upload GIS Files'}
          </button>

          <p className="h3-help">
            GeoJSON, Shapefile ZIP and GeoParquet
          </p>

          {/* ONLINE GIS DATA */}

          <label htmlFor="online-gis-url">
            Online GIS File or ArcGIS REST URL
          </label>

          <input
            id="online-gis-url"
            type="url"
            value={onlineUrl}
            placeholder="https://..."
            onChange={(event) =>
              setOnlineUrl(event.target.value)
            }
          />

          <button
            type="button"
            disabled={!mapReady || busy}
            onClick={handleOnlineFile}
          >
            Load Online Layer
          </button>

          <p className="h3-help">
            Supports direct GIS files and ArcGIS
            MapServer/FeatureServer layer URLs.
          </p>

          {/* STATUS */}

          <p className="status" role="status">
            {status}
          </p>

          {/* ======================================= */}
          {/* MAP LAYERS */}
          {/* ======================================= */}

          <h3>Map Layers ({layers.length})</h3>

          <div className="layer-list">

            {layers.length === 0 ? (
              <p className="h3-help">
                No GIS layers loaded.
              </p>
            ) : (
              layers.map((layer) => (
                <div
                  className="layer-item"
                  key={layer.id}
                >

                  <div className="layer-title">

                    <input
                      type="checkbox"
                      checked={layer.visible}
                      onChange={() =>
                        toggleLayer(layer.id)
                      }
                      aria-label={`Show ${layer.name}`}
                    />

                    <input
                      type="color"
                      value={layer.color}
                      onChange={(event) =>
                        changeLayerColor(
                          layer.id,
                          event.target.value
                        )
                      }
                      aria-label={`Colour for ${layer.name}`}
                    />

                    <span className="layer-name">
                      {layer.name}
                    </span>

                  </div>

                  <small>
                    {layer.geojson.features.length} features
                  </small>

                  {layer.sourceType === 'arcgis-rest' && (
                    <p className="h3-help">
                      Source: ArcGIS REST
                    </p>
                  )}

                  {layer.truncated && (
                    <p className="h3-help">
                      Warning: Partial dataset loaded.
                      Not suitable for complete-area analysis.
                    </p>
                  )}

                  {layer.graduated && (
                    <p className="h3-help">
                      Graduated suitability colours
                    </p>
                  )}

                  <div className="layer-actions">

                    <button
                      type="button"
                      onClick={() =>
                        zoomLayer(layer.id)
                      }
                    >
                      Zoom
                    </button>

                    <button
                      type="button"
                      className="remove-button"
                      onClick={() =>
                        removeLayer(layer.id)
                      }
                    >
                      Remove
                    </button>

                  </div>

                </div>
              ))
            )}

          </div>

          {/* ======================================= */}
          {/* H3 HEXAGON GENERATOR */}
          {/* ======================================= */}

          <section className="h3-tool">

            <h3>H3 Hexagon Generator</h3>

            <label htmlFor="boundary-method">
              Analysis Boundary
            </label>

            <select
              id="boundary-method"
              value={boundaryMethod}
              onChange={(event) => {
                resetBoundary()
                setBoundaryMethod(event.target.value)
              }}
            >
              <option value="draw">
                Draw Polygon
              </option>

              <option value="selected">
                Select Multiple Polygons
              </option>

              <option value="layer">
                Entire Polygon Layer
              </option>

              <option value="extent">
                Outermost Layer Extent
              </option>
            </select>

            {boundaryMethod !== 'draw' && (
              <>
                <label htmlFor="boundary-layer">
                  Polygon Layer
                </label>

                <select
                  id="boundary-layer"
                  value={boundaryLayerId}
                  onChange={(event) => {
                    resetBoundary()

                    const id = event.target.value

                    boundaryLayerRef.current = id
                    setBoundaryLayerId(id)
                  }}
                >
                  <option value="">
                    Select Polygon Layer
                  </option>

                  {polygonLayers.map((layer) => (
                    <option
                      key={layer.id}
                      value={layer.id}
                    >
                      {layer.name}
                    </option>
                  ))}
                </select>
              </>
            )}

            {/* DRAW POLYGON */}

            {boundaryMethod === 'draw' && (
              <>
                <button
                  type="button"
                  disabled={!mapReady}
                  onClick={startDrawing}
                >
                  Start Drawing
                </button>

                <button
                  type="button"
                  disabled={!drawing}
                  onClick={finishDrawing}
                >
                  Finish Polygon
                </button>

                {drawing && (
                  <p className="h3-help">
                    Click the map to add at least
                    three polygon vertices.
                  </p>
                )}

                {drawnPolygon && !drawing && (
                  <p className="polygon-selected-message">
                    Analysis polygon ready.
                  </p>
                )}
              </>
            )}

            {/* MULTIPLE POLYGON SELECTION */}

            {boundaryMethod === 'selected' && (
              <div className="polygon-selection-tool">

                <h4>Multiple Polygon Selection</h4>

                <button
                  type="button"
                  className="polygon-select-button"
                  disabled={
                    !boundaryLayerId ||
                    !mapReady ||
                    selecting ||
                    !layerStore.current.get(
                      boundaryLayerId
                    )?.visible
                  }
                  onClick={startSelection}
                >
                  Start Selecting Polygons
                </button>

                <button
                  type="button"
                  className="finish-selection-button"
                  disabled={!selecting}
                  onClick={finishSelection}
                >
                  Finish Selection
                </button>

                <button
                  type="button"
                  className="clear-selection-button"
                  disabled={selectedIndices.length === 0}
                  onClick={clearSelection}
                >
                  Clear Selection
                </button>

                <div className="selection-count">
                  Selected Polygons:
                  <strong> {selectedIndices.length}</strong>
                </div>

                {selecting && (
                  <p className="h3-help">
                    Click polygons to select or deselect
                    them. Click Finish Selection when done.
                  </p>
                )}

                {selectedIndices.length > 0 &&
                  !selecting && (
                    <p className="polygon-selected-message">
                      {selectedIndices.length} polygons selected.
                      Ready for H3 generation.
                    </p>
                  )}

              </div>
            )}

            {boundaryMethod === 'layer' && (
              <p className="h3-help">
                Generate hexagons across all polygons
                in the selected layer.
              </p>
            )}

            {boundaryMethod === 'extent' && (
              <p className="h3-help">
                Generate hexagons across the rectangular
                extent of the selected polygon layer.
              </p>
            )}

            {/* HEXAGON SIZE */}

            <label htmlFor="resolution-mode">
              Hexagon Size Method
            </label>

            <select
              id="resolution-mode"
              value={resolutionMode}
              onChange={(event) =>
                setResolutionMode(event.target.value)
              }
            >
              <option value="resolution">
                H3 Resolution
              </option>

              <option value="area">
                Approximate Area (km²)
              </option>
            </select>

            {resolutionMode === 'resolution' ? (
              <>
                <label htmlFor="h3-resolution">
                  H3 Resolution
                </label>

                <select
                  id="h3-resolution"
                  value={resolution}
                  onChange={(event) =>
                    setResolution(
                      Number(event.target.value)
                    )
                  }
                >
                  {Array.from(
                    { length: 16 },
                    (_, index) => (
                      <option
                        key={index}
                        value={index}
                      >
                        H{index}
                      </option>
                    )
                  )}
                </select>
              </>
            ) : (
              <>
                <label htmlFor="target-area">
                  Target Hexagon Area (km²)
                </label>

                <input
                  id="target-area"
                  type="number"
                  min="0.000001"
                  step="any"
                  value={targetArea}
                  onChange={(event) =>
                    setTargetArea(event.target.value)
                  }
                />
              </>
            )}

            {selectedResolution !== null ? (
              <p className="h3-help">
                Selected Resolution: H{selectedResolution}
                <br />
                Average Cell Area:{' '}
                {getResolutionArea(
                  selectedResolution
                ).toLocaleString(undefined, {
                  maximumFractionDigits: 6
                })} km²
              </p>
            ) : (
              <p className="h3-help">
                {resolutionError ||
                  'Enter a valid resolution.'}
              </p>
            )}

            <button
              type="button"
              className="generate-h3-button"
              disabled={
                !mapReady ||
                busy ||
                !boundaryReady ||
                selectedResolution === null
              }
              onClick={handleGenerateHexagons}
            >
              Generate Hexagons
            </button>

            {!boundaryReady && (
              <p className="h3-help">
                Complete the selected boundary method
                before generating hexagons.
              </p>
            )}

          </section>

          {/* ======================================= */}
          {/* MULTI-LAYER SPATIAL OVERLAY */}
          {/* ======================================= */}

          <section className="h3-tool">

            <h3>Spatial Overlay Analysis</h3>

            <p className="h3-help">
              Select one H3 grid and add multiple
              spatial indicators.
            </p>

            <label htmlFor="analysis-grid">
              H3 Analysis Grid
            </label>

            <select
              id="analysis-grid"
              value={gridId}
              onChange={(event) => {
                setGridId(event.target.value)
                setAnalysisId('')
                setScoreId('')
                setScoring([])
              }}
            >
              <option value="">
                Select H3 Layer
              </option>

              {h3Layers.map((layer) => (
                <option
                  key={layer.id}
                  value={layer.id}
                >
                  {layer.name}
                  {' '}({layer.geojson.features.length} cells)
                </option>
              ))}
            </select>

            <h4>Analysis Indicators</h4>

            {indicators.map((indicator, index) => {

              const sourceLayer =
                layerStore.current.get(
                  indicator.layerId
                )

              const fields = sourceLayer
                ? getNumericFields(sourceLayer.geojson)
                : []

              const needsField = [
                'point_sum',
                'population'
              ].includes(indicator.operation)

              const sourceCategories = sourceLayer
                ? getLayerGeometryCategories(
                    sourceLayer.geojson
                  )
                : []

              const expectedGeometry =
                OPERATIONS.find(
                  (operation) =>
                    operation.value === indicator.operation
                )?.geometry

              const geometryCompatible =
                !sourceLayer ||
                sourceCategories.includes(
                  expectedGeometry
                )

              return (
                <div
                  className="scoring-indicator"
                  key={indicator.id}
                >

                  <h4>Indicator {index + 1}</h4>

                  <label>Source GIS Layer</label>

                  <select
                    value={indicator.layerId}
                    onChange={(event) =>
                      updateIndicator(
                        indicator.id,
                        {
                          layerId: event.target.value,
                          field: ''
                        }
                      )
                    }
                  >
                    <option value="">
                      Select GIS Layer
                    </option>

                    {layers
                      .filter((layer) =>
                        layer.id !== gridId
                      )
                      .map((layer) => (
                        <option
                          key={layer.id}
                          value={layer.id}
                        >
                          {layer.name}
                        </option>
                      ))}
                  </select>

                  <label>Spatial Calculation</label>

                  <select
                    value={indicator.operation}
                    onChange={(event) =>
                      updateIndicator(
                        indicator.id,
                        {
                          operation: event.target.value,
                          field: ''
                        }
                      )
                    }
                  >
                    {OPERATIONS.map((operation) => (
                      <option
                        key={operation.value}
                        value={operation.value}
                      >
                        {operation.label}
                      </option>
                    ))}
                  </select>

                  {!geometryCompatible && (
                    <p className="h3-help">
                      Warning: This operation requires
                      {` ${expectedGeometry} `}
                      geometry.
                    </p>
                  )}

                  {needsField && (
                    <>
                      <label>Numeric Attribute</label>

                      <select
                        value={indicator.field}
                        onChange={(event) =>
                          updateIndicator(
                            indicator.id,
                            {
                              field: event.target.value
                            }
                          )
                        }
                      >
                        <option value="">
                          Select Attribute
                        </option>

                        {fields.map((field) => (
                          <option
                            key={field}
                            value={field}
                          >
                            {field}
                          </option>
                        ))}
                      </select>
                    </>
                  )}

                  <label>Output Attribute Name</label>

                  <input
                    type="text"
                    value={indicator.outputField}
                    onChange={(event) =>
                      updateIndicator(
                        indicator.id,
                        {
                          outputField: event.target.value
                        }
                      )
                    }
                    placeholder="e.g. hotel_count"
                  />

                  <label>Initial Scoring Weight</label>

                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={indicator.weight}
                    onChange={(event) =>
                      updateIndicator(
                        indicator.id,
                        {
                          weight: event.target.value
                        }
                      )
                    }
                  />

                  <label>Scoring Direction</label>

                  <select
                    value={indicator.direction}
                    onChange={(event) =>
                      updateIndicator(
                        indicator.id,
                        {
                          direction: event.target.value
                        }
                      )
                    }
                  >
                    <option value="positive">
                      Higher is Better
                    </option>

                    <option value="negative">
                      Lower is Better
                    </option>
                  </select>

                  <button
                    type="button"
                    className="remove-button"
                    onClick={() =>
                      removeIndicator(indicator.id)
                    }
                  >
                    Remove Indicator
                  </button>

                </div>
              )
            })}

            <button
              type="button"
              disabled={!gridId || busy}
              onClick={addIndicator}
            >
              + Add Analysis Indicator
            </button>

            <p className="h3-help">
              Configured indicators:
              {' '}{indicators.length}
            </p>

            <button
              type="button"
              className="generate-h3-button"
              disabled={
                !gridId ||
                indicators.length === 0 ||
                busy ||
                indicators.some((item) => {
                  const source =
                    layerStore.current.get(item.layerId)

                  const expected =
                    OPERATIONS.find(
                      (operation) =>
                        operation.value === item.operation
                    )?.geometry

                  const compatible =
                    source &&
                    getLayerGeometryCategories(
                      source.geojson
                    ).includes(expected)

                  const needsField = [
                    'point_sum',
                    'population'
                  ].includes(item.operation)

                  return (
                    !source ||
                    !compatible ||
                    !item.outputField.trim() ||
                    (needsField && !item.field)
                  )
                })
              }
              onClick={handleRunOverlays}
            >
              Run Spatial Overlays
            </button>

            {analysisLayer && (
              <div className="overlay-summary">

                <h4>Spatial Overlay Completed</h4>

                <p>
                  Result: {analysisLayer.name}
                </p>

                <p>
                  H3 Cells:
                  {' '}
                  {analysisLayer.geojson.features.length}
                </p>

                <p>
                  Indicators:
                  {' '}{scoring.length}
                </p>

              </div>
            )}

          </section>

          {/* ======================================= */}
          {/* SUITABILITY SCORING */}
          {/* ======================================= */}

          <section className="h3-tool">

            <h3>Suitability Scoring</h3>

            <p className="h3-help">
              Apply weights to the calculated indicators
              and generate suitability scores from 0 to 100.
            </p>

            {!analysisLayer && (
              <p className="h3-help">
                Run spatial overlays first.
              </p>
            )}

            {analysisLayer && (
              <div className="overlay-summary">

                <strong>Analysis Dataset</strong>

                <p>{analysisLayer.name}</p>

                <p>
                  Hexagons:
                  {' '}
                  {analysisLayer.geojson.features.length}
                </p>

              </div>
            )}

            {scoring.map((indicator, index) => (
              <div
                className="scoring-indicator"
                key={`${indicator.field}-${index}`}
              >

                <strong>
                  {indicator.field}
                </strong>

                <label>Weight</label>

                <input
                  type="number"
                  min="0"
                  step="1"
                  value={indicator.weight}
                  onChange={(event) =>
                    updateScore(
                      index,
                      {
                        weight: event.target.value
                      }
                    )
                  }
                />

                <label>Scoring Direction</label>

                <select
                  value={indicator.direction}
                  onChange={(event) =>
                    updateScore(
                      index,
                      {
                        direction: event.target.value
                      }
                    )
                  }
                >
                  <option value="positive">
                    Higher is Better
                  </option>

                  <option value="negative">
                    Lower is Better
                  </option>
                </select>

              </div>
            ))}

            {scoring.length > 0 && (
              <div className="overlay-summary">

                <strong>Total Weight</strong>

                <p>
                  {scoring.reduce(
                    (sum, item) =>
                      sum + (Number(item.weight) || 0),
                    0
                  )}
                </p>

                <p className="h3-help">
                  Weights are normalized automatically.
                </p>

              </div>
            )}

            <button
              type="button"
              className="generate-h3-button"
              disabled={
                !analysisLayer ||
                scoring.length === 0 ||
                busy ||
                !scoring.some(
                  (item) => Number(item.weight) > 0
                )
              }
              onClick={handleCalculateScores}
            >
              Calculate Suitability Score
            </button>

            {scoredLayer && (
              <div className="overlay-summary">

                <h4>Scoring Completed</h4>

                <p>
                  Result Layer:
                  {' '}{scoredLayer.name}
                </p>

                <p>
                  Scored Hexagons:
                  {' '}
                  {scoredLayer.geojson.features.length}
                </p>

                <p>
                  Graduated colours are displayed
                  on the map.
                </p>

              </div>
            )}

            {scoredLayer && (
              <div className="suitability-legend">

                <h4>Suitability Score Legend</h4>

                {[
                  ['#b91c1c', '0–20: Very Low'],
                  ['#ea580c', '20–40: Low'],
                  ['#facc15', '40–60: Moderate'],
                  ['#86efac', '60–80: High'],
                  ['#166534', '80–100: Very High']
                ].map(([color, label]) => (
                  <div
                    className="legend-item"
                    key={label}
                  >
                    <span
                      style={{
                        backgroundColor: color
                      }}
                    />

                    {label}
                  </div>
                ))}

              </div>
            )}

            <button
              type="button"
              className="export-button"
              disabled={!scoredLayer || busy}
              onClick={handleExportScores}
            >
              Export Scored H3 to GeoParquet
            </button>

          </section>

        </aside>

        {/* MAP */}

        <main
          className="map-area"
          ref={mapContainer}
        />

      </div>
    </div>
  )
}

export default App