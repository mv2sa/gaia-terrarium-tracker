const { expect } = require('@playwright/test');

async function expectMeasurementChart(page, dimension, expected) {
  const evidence = await page.locator(`#${dimension}-chart`).evaluate(canvas => {
    const chart = window.Chart.getChart(canvas), dataset = chart.data.datasets[0], meta = chart.getDatasetMeta(0);
    // Chart.js 4.5.1 is pinned locally. Its line element and segment indices let us
    // isolate the actual stroke from grid/target pixels without changing records.
    const line = meta.dataset, width = line.options.borderWidth;
    chart.draw();
    const before = chart.ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let after;
    try {
      line.options.borderWidth = 0; chart.draw();
      after = chart.ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    } finally { line.options.borderWidth = width; chart.draw(); }
    const differs = pixel => [0, 1, 2, 3].some(channel => before[pixel * 4 + channel] !== after[pixel * 4 + channel]);
    let strokePixels = 0;
    for (let pixel = 0; pixel < canvas.width * canvas.height; pixel++) if (differs(pixel)) strokePixels++;
    const midpointPixels = meta.data.slice(1).map((point, index) => {
      const previous = meta.data[index], ratio = chart.currentDevicePixelRatio;
      const x = Math.round((previous.x + point.x) * ratio / 2), y = Math.round((previous.y + point.y) * ratio / 2);
      let count = 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        if (differs((y + dy) * canvas.width + x + dx)) count++;
      }
      return count;
    });
    const callbacks = chart.options.plugins.tooltip.callbacks;
    return { type: chart.config.type, xType: chart.options.scales.x.type, zero: chart.options.scales.y.beginAtZero,
      datasetCount: chart.data.datasets.length, points: dataset.data,
      options: { showLine: dataset.showLine, borderWidth: width, tension: line.options.tension, spanGaps: line.options.spanGaps, fill: line.options.fill },
      segments: line.segments.filter(segment => segment.end > segment.start).map(segment => ({ start: segment.start, end: segment.end, loop: segment.loop })),
      markers: meta.data.map(point => ({ x: point.x, y: point.y, skip: point.skip, radius: point.options.radius, borderWidth: point.options.borderWidth })),
      tooltips: dataset.data.map((point, dataIndex) => ({ date: callbacks.title([{ dataIndex }]), value: callbacks.label({ dataIndex }) })),
      strokePixels, midpointPixels };
  });
  expect(evidence.type).toBe('scatter'); expect(evidence.xType).toBe('linear'); expect(evidence.zero).toBe(false);
  expect(evidence.datasetCount).toBe(1);
  expect(evidence.options).toEqual({ showLine: true, borderWidth: 2, tension: 0, spanGaps: false, fill: false });
  expect(evidence.points).toHaveLength(expected.length);
  for (const [index, item] of expected.entries()) {
    expect(evidence.points[index].x).toBe(Date.parse(`${item.date}T00:00:00Z`));
    expect(evidence.points[index].y).toBeCloseTo(item.y, 12);
    expect(evidence.tooltips[index]).toEqual({ date: item.title, value: item.value });
    expect(evidence.markers[index]).toMatchObject({ skip: false, radius: 4, borderWidth: 1 });
    expect(Number.isFinite(evidence.markers[index].x) && Number.isFinite(evidence.markers[index].y)).toBe(true);
  }
  if (expected.length > 1) {
    expect(evidence.segments).toEqual([{ start: 0, end: expected.length - 1, loop: false }]);
    expect(evidence.strokePixels).toBeGreaterThan(20);
    for (const pixels of evidence.midpointPixels) expect(pixels).toBeGreaterThan(0);
    const [first, second, last] = evidence.markers;
    if (last) expect((second.x - first.x) / (last.x - first.x)).toBeCloseTo((evidence.points[1].x - evidence.points[0].x) / (evidence.points[2].x - evidence.points[0].x), 6);
  } else {
    expect(evidence.segments).toEqual([]); expect(evidence.strokePixels).toBe(0); expect(evidence.midpointPixels).toEqual([]);
  }
  return evidence;
}

module.exports = { expectMeasurementChart };
