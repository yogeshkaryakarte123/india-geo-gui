function toNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null
  }

  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function calculateWeightedScores(
  geojson,
  indicators
) {
  if (!geojson?.features?.length) {
    throw new Error('No H3 features available.')
  }

  if (!indicators.length) {
    throw new Error('Add scoring indicators.')
  }

  const totalWeight = indicators.reduce(
    (sum, item) => sum + Number(item.weight),
    0
  )

  if (
    !Number.isFinite(totalWeight) ||
    totalWeight <= 0 ||
    indicators.some(
      (item) =>
        !Number.isFinite(Number(item.weight)) ||
        Number(item.weight) < 0
    )
  ) {
    throw new Error('Enter valid non-negative weights.')
  }

  const prepared = indicators.map((indicator) => {
    const values = geojson.features.map(
      (feature) =>
        toNumber(feature.properties?.[indicator.field])
    )

    const valid = values.filter((v) => v !== null)

    if (!valid.length) {
      throw new Error(
        `No valid values for ${indicator.field}`
      )
    }

    const min = Math.min(...valid)
    const max = Math.max(...valid)

    return {
      ...indicator,
      values,
      min,
      max
    }
  })

  const features = geojson.features.map((feature, index) => {
    const properties = {
      ...(feature.properties || {})
    }

    let weightedTotal = 0
    let appliedWeight = 0

    for (const indicator of prepared) {
      const value = indicator.values[index]

      if (value === null) {
        properties[`${indicator.field}_score`] = null
        continue
      }

      let score

      if (indicator.max === indicator.min) {
        score = 50
      } else {
        score =
          100 *
          (value - indicator.min) /
          (indicator.max - indicator.min)
      }

      if (indicator.direction === 'negative') {
        score = 100 - score
      }

      properties[`${indicator.field}_score`] = score

      const weight = Number(indicator.weight)

      weightedTotal += score * weight
      appliedWeight += weight
    }

    properties.suitability_score =
      appliedWeight > 0
        ? weightedTotal / appliedWeight
        : null

    return {
      ...feature,
      properties
    }
  })

  return {
    type: 'FeatureCollection',
    features
  }
}