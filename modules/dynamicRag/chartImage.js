/**
 * modules/dynamicRag/chartImage.js
 *
 * 3 Dec (Sneha: charts in the chat): draws a chart of the answer as a PNG
 * picture on the server and gives it back as base64 text, so the picture
 * travels inside the same chat reply as the written answer.
 *
 * The chart DATA is made by code from the stored 10-K numbers
 * (generateAnswer.js, chartsOf); this file only draws it. Same drawing
 * tools and the same look as the old DI chat (modules/decisionIntelligenceV2/
 * sec/chartPipeline.js): chart.js on a node canvas, black text, darker grid
 * lines, on a WHITE background (the answer card is white).
 * (3 Dec, seccheck #16-18: the old chat also made the background see-through
 * with "sharp"; on Windows "sharp" cannot load next to the canvas tool
 * (ERR_DLOPEN_FAILED: both bring their own picture libraries), so this file
 * does not use it: one drawing, no second library.)
 *
 * The drawing runs in its OWN small Node process (this same file, started
 * with "--draw"): the server already holds "sharp" (the old DI chat loads
 * it at start), and on Windows the canvas tool then cannot load in the same
 * process ("The specified procedure could not be found", seccheck #16-19).
 * A separate process holds only the canvas tool, on every system, and a
 * crash while drawing can never stop the server. Only the chart data goes
 * in; only the pictures come out.
 *
 * Never breaks an answer: if the drawing tools cannot be loaded or a
 * drawing fails, the chart keeps its data and simply has no picture.
 *
 * Chart shape (from chartsOf):
 *   { kind: 'bar'|'line'|'pie'|'scatter', title, unit, labels, series:
 *     [{ name, values }], points: [{ label, x, y }], x_label, y_label, note }
 *   values / x / y are in million USD.
 *   15 Dec: a chart from the client's documents (docCharts.js) carries
 *   value_text { prefix, suffix } ("INR " + " cr"): its values are written
 *   as they are ("INR 1,405.02 cr"), never as million USD. Without it, as before.
 */

const { spawn } = require('child_process');

const WIDTH = 760;
const HEIGHT = 460;
const PALETTE = ['#0088CC', '#E63946', '#F4A300', '#2A9D8F', '#7B2CBF', '#F77F00', '#06A77D', '#5C6B73', '#C9184A', '#3A86FF'];
const TEXT = '#000000';
const GRID = 'rgba(0,0,0,0.15)';

// the drawing tools are loaded only when a chart is drawn (never for an
// answer with no chart), once
let tools = null;
function loadTools() {
  if (tools) return tools;
  const { ChartJSNodeCanvas } = require('chartjs-node-canvas');
  tools = {
    canvas: new ChartJSNodeCanvas({
      width: WIDTH,
      height: HEIGHT,
      backgroundColour: 'white',
      chartCallback: (ChartJS) => {
        ChartJS.defaults.color = TEXT;
        ChartJS.defaults.borderColor = GRID;
        ChartJS.defaults.font.weight = '500';
      },
    }),
  };
  return tools;
}

// million USD -> "$63.4B" / "$950M" / "-$1.1B"
function money(millions) {
  if (millions == null || !Number.isFinite(Number(millions))) return 'n/a';
  const v = Number(millions);
  const sign = v < 0 ? '-' : '';
  const a = Math.abs(v);
  if (a >= 1000) return `${sign}$${(a / 1000).toFixed(a >= 100000 ? 0 : 1)}B`;
  return `${sign}$${Math.round(a)}M`;
}

const titleOf = (chart) => ({ display: true, text: chart.title, font: { size: 15, weight: '600' }, color: TEXT, padding: { bottom: chart.note ? 2 : 10 } });
// 15 Dec: a chart from documents has a longer note: it is cut into lines
// (one long line was drawn tiny). SEC chart notes stay exactly as before.
function noteLines(text, max = 115) {
  const lines = [];
  let line = '';
  for (const w of String(text || '').split(/\s+/).filter(Boolean)) {
    if (line && (line + ' ' + w).length > max) { lines.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines;
}
const subtitleOf = (chart) => ({ display: Boolean(chart.note), text: chart.from_documents ? noteLines(chart.note) : (chart.note || ''), font: { size: 11, weight: '400' }, color: '#333333', padding: { bottom: 10 } });
const moneyAxis = (label, fmt = money) => ({ ticks: { callback: (v) => fmt(v), color: TEXT }, grid: { color: GRID }, ...(label ? { title: { display: true, text: label, color: TEXT } } : {}) });
// how a chart writes its values: million USD (SEC), or as given (documents)
function valueWriter(chart) {
  const vt = chart && chart.value_text;
  if (!vt) return money;
  return (v) => (v == null || !Number.isFinite(Number(v)) ? 'n/a'
    : `${Number(v) < 0 ? '-' : ''}${vt.prefix || ''}${Math.abs(Number(v)).toLocaleString('en-US', { maximumFractionDigits: 2 })}${vt.suffix || ''}`);
}

// the value on top of each bar (a picture has no hover)
const barValuesWith = (fmt) => ({
  id: 'barValues',
  afterDatasetsDraw(chart) {
    const { ctx } = chart;
    ctx.save();
    ctx.font = '500 11px sans-serif';
    ctx.fillStyle = TEXT;
    ctx.textAlign = 'center';
    chart.data.datasets.forEach((ds, i) => {
      chart.getDatasetMeta(i).data.forEach((bar, k) => {
        const v = ds.data[k];
        if (v == null) return;
        ctx.textBaseline = v < 0 ? 'top' : 'bottom';
        ctx.fillText(fmt(v), bar.x, v < 0 ? bar.y + 3 : bar.y - 3);
      });
    });
    ctx.restore();
  },
});
const barValues = barValuesWith(money);
// the name next to each point of a scatter chart
const pointNames = {
  id: 'pointNames',
  afterDatasetsDraw(chart) {
    const { ctx } = chart;
    ctx.save();
    ctx.font = '500 11px sans-serif';
    ctx.fillStyle = TEXT;
    ctx.textBaseline = 'middle';
    chart.data.datasets.forEach((ds, i) => {
      chart.getDatasetMeta(i).data.forEach((pt, k) => {
        const name = ds.data[k] && ds.data[k].label;
        if (name) ctx.fillText(name, pt.x + 8, pt.y);
      });
    });
    ctx.restore();
  },
};

/** The chart.js settings for one chart of the answer. */
function chartConfig(chart) {
  const series = chart.series || [];
  const fmt = valueWriter(chart);
  if (chart.kind === 'pie') {
    const values = (series[0] && series[0].values) || [];
    // each slice's share of the whole pie, worked out by code ("share" asked)
    const total = values.reduce((a, v) => a + (Number(v) || 0), 0);
    const pct = (v) => (total > 0 ? `, ${Math.round((Number(v) / total) * 100)}%` : '');
    return {
      type: 'pie',
      data: { labels: chart.labels.map((l, i) => `${l} (${fmt(values[i])}${pct(values[i])})`), datasets: [{ data: values, backgroundColor: PALETTE }] },
      options: { plugins: { title: titleOf(chart), subtitle: subtitleOf(chart), legend: { position: 'right', labels: { color: TEXT } } } },
    };
  }
  if (chart.kind === 'scatter') {
    return {
      type: 'scatter',
      data: { datasets: [{ label: chart.title, data: (chart.points || []).map((p) => ({ x: p.x, y: p.y, label: p.label })), backgroundColor: PALETTE[0], pointRadius: 6 }] },
      options: {
        layout: { padding: { right: 70 } },
        plugins: { title: titleOf(chart), subtitle: subtitleOf(chart), legend: { display: false } },
        scales: { x: moneyAxis(chart.x_label, fmt), y: moneyAxis(chart.y_label, fmt) },
      },
      plugins: [pointNames],
    };
  }
  if (chart.kind === 'line') {
    return {
      type: 'line',
      data: {
        labels: chart.labels,
        datasets: series.map((s, i) => ({ label: s.name, data: s.values, borderColor: PALETTE[i % PALETTE.length], backgroundColor: PALETTE[i % PALETTE.length], tension: 0, pointRadius: 4, spanGaps: false })),
      },
      options: {
        plugins: { title: titleOf(chart), subtitle: subtitleOf(chart), legend: { display: series.length > 1, labels: { color: TEXT } } },
        scales: { x: { ticks: { color: TEXT }, grid: { color: GRID } }, y: moneyAxis(undefined, fmt) },
      },
    };
  }
  // bar: one bar per company (one colour each)
  const values = (series[0] && series[0].values) || [];
  return {
    type: 'bar',
    data: { labels: chart.labels, datasets: [{ label: series[0] ? series[0].name : '', data: values, backgroundColor: chart.labels.map((_, i) => PALETTE[i % PALETTE.length]) }] },
    options: {
      layout: { padding: { top: 6 } },
      plugins: { title: titleOf(chart), subtitle: subtitleOf(chart), legend: { display: false } },
      scales: { x: { ticks: { color: TEXT, autoSkip: false, maxRotation: 35 }, grid: { color: GRID } }, y: moneyAxis(undefined, fmt) },
    },
    plugins: [fmt === money ? barValues : barValuesWith(fmt)],
  };
}

/**
 * Draw one chart. @returns base64 PNG text (no "data:" start), or null when
 * it cannot be drawn (the reason is given back).
 */
async function drawChart(chart) {
  try {
    const { canvas } = loadTools();
    const png = await canvas.renderToBuffer(chartConfig(chart), 'image/png');
    return { image: png.toString('base64') };
  } catch (err) {
    return { image: null, error: String(err.message || err).slice(0, 200) };
  }
}

// The longest one drawing (all charts of one answer) may take
const DRAW_TIMEOUT_MS = 20000;

// Start this file as its own process, give it the chart data, read back
// one { image } or { error } per chart. Never throws.
function drawInOwnProcess(charts, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let errText = '';
    let done = false;
    let timer = null;
    let child = null;
    const finish = (r) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(r); };
    try {
      child = spawn(process.execPath, [__filename, '--draw'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      finish({ error: `the drawing process could not start (${String(e.message).slice(0, 120)})` });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch (_) { /* already gone */ }
      finish({ error: `the drawing took longer than ${timeoutMs / 1000} s` });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errText += d; });
    child.on('error', (e) => finish({ error: `the drawing process failed (${String(e.message).slice(0, 120)})` }));
    child.on('close', (code) => {
      try {
        const results = JSON.parse(out);
        if (!Array.isArray(results)) throw new Error('not a list');
        finish({ results });
      } catch (_) {
        finish({ error: `the drawing process stopped (code ${code})${errText ? `: ${errText.trim().slice(0, 150)}` : ''}` });
      }
    });
    child.stdin.on('error', () => { /* the process ended early: said by "close" */ });
    // the data only (never a picture of an earlier drawing)
    child.stdin.end(JSON.stringify(charts.map(({ image, image_error, ...data }) => data)));
  });
}

/** Draw every chart of an answer (in place: chart.image = "data:image/png;base64,..."). Never throws. */
async function drawCharts(charts, { timeoutMs = DRAW_TIMEOUT_MS } = {}) {
  const problems = [];
  const list = charts || [];
  if (!list.length) return problems;
  const drawn = await drawInOwnProcess(list, timeoutMs);
  list.forEach((c, i) => {
    const { image, error } = (drawn.results && drawn.results[i]) || { image: null, error: drawn.error || 'no picture came back' };
    if (image) { c.image = `data:image/png;base64,${image}`; delete c.image_error; }
    // the reason travels with the chart (the numbers stay; the screen shows no picture)
    else { c.image_error = error; problems.push(`the chart "${c.title}" could not be drawn (${error}); its numbers are still in the answer`); }
  });
  return problems;
}

module.exports = { drawChart, drawCharts, chartConfig, money, valueWriter, noteLines };

// Started as the drawing process ("node chartImage.js --draw"): read the
// chart data, draw each chart, print the pictures as one JSON list
if (require.main === module && process.argv.includes('--draw')) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', async () => {
    let charts = [];
    try { charts = JSON.parse(input); } catch (_) { charts = []; }
    const results = [];
    for (const c of Array.isArray(charts) ? charts : []) results.push(await drawChart(c));
    process.stdout.write(JSON.stringify(results));
  });
}
