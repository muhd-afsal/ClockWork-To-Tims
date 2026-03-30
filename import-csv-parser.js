const OUTPUT_HEADER = [
  "Minutes",
  "User",
  "User Id",
  "Work Item Id",
  "Work Item Title",
  "Date",
  "Week",
  "Type",
  "Comment",
  "Project",
  "Parent Id",
  "Parent Title",
];

const SOURCE_COLUMNS = {
  issue_key: ["Issue Key"],
  issue_summary: ["Issue Summary"],
  issue_type: ["Issue Type"],
  start_date: ["Start Date"],
  time_spent_seconds: ["Time Spent (seconds)"],
  time_spent_minutes: ["Minutes"],
  comment: ["Comment"],
  author: ["Author"],
  author_id: ["Author's Account Id"],
  project_key: ["Project Key"],
  project_name: ["Project Name"],
  labels: ["Labels"],
  parent_key: ["Parent Key"],
  parent_summary: ["Parent Summary"],
};

const CONFIG = {
  projectNameOverrides: {
    FizioTracker: "FizioTrackr",
  },
  excludedIssueIds: new Set(["FIZ-275", "FIZ-267"]),
  commentWorkTypeMap: {
    task: "Task",
    subtask: "Task",
    bug: "Bug",
  },
  activityOverrides: {
    "FIZ-258": "Meetings",
    "FIZ-546": "Documentation",
    "FIZ-547": "Coding",
    "FIZ-549": "Documentation",
    "FIZ-559": "Documentation",
    "FIZ-561": "Design",
    "FIZ-563": "Design",
    "FIZ-564": "Documentation",
    "FIZ-565": "Documentation",
    "FIZ-566": "Documentation",
    "FIZ-567": "Documentation",
    "FIZ-582": "Meetings",
    "FIZ-558": "Documentation",
    "FIZ-570": "Documentation",
    "FIZ-557": "Documentation",
    "FIZ-575": "Documentation",
    "FIZ-576": "Design",
    "FIZ-577": "Coding",
    "FIZ-560": "Documentation",
    "FIZ-569": "Documentation",
    "FIZ-562": "Design",
    "FIZ-580": "Coding",
    "FIZ-584": "Coding",
    "FIZ-589": "Documentation",
    "FIZ-586": "Documentation",
    "FIZ-590": "Coding",
    "FIZ-591": "Analysis",
  },
  typeLabels: [
    "Coding",
    "Meeting",
    "Documentation",
    "Analysis",
    "Design",
  ],
};

const state = {
  csvText: "",
  outputRows: [],
  fileName: "",
};

const fileInput = document.getElementById("file-input");
const processBtn = document.getElementById("process-btn");
const downloadBtn = document.getElementById("download-btn");
const clearBtn = document.getElementById("clear-btn");
const selectedFile = document.getElementById("selected-file");
const preview = document.getElementById("preview");
const status = document.getElementById("status");

function normalizeText(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).trim();
}

function escapeHtml(value) {
  return normalizeText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function firstNonEmpty(row, aliases) {
  for (const name of aliases) {
    const value = normalizeText(row[name]);
    if (value) {
      return value;
    }
  }
  return "";
}

function compactText(value) {
  return normalizeText(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseIntValue(value) {
  const text = normalizeText(value);
  if (!text) {
    return 0;
  }
  const number = Number(text);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

function isValidDate(year, month, day) {
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year
    && candidate.getUTCMonth() === month - 1
    && candidate.getUTCDate() === day;
}

function parseDate(value) {
  const text = normalizeText(value);
  if (!text) {
    return null;
  }

  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (isValidDate(year, month, day)) {
      return { year, month, day };
    }
  }

  match = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (isValidDate(year, month, day)) {
      return { year, month, day };
    }
  }

  match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) {
    const first = Number(match[1]);
    const second = Number(match[2]);
    const year = Number(match[3]);
    if (isValidDate(year, second, first)) {
      return { year, month: second, day: first };
    }
    if (isValidDate(year, first, second)) {
      return { year, month: first, day: second };
    }
  }

  return null;
}

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function dateKey(date) {
  return `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;
}

function dateAtMidnight(date) {
  return `${dateKey(date)}T00:00:00`;
}

function toUtcDate(date) {
  return new Date(Date.UTC(date.year, date.month - 1, date.day));
}

function weekLabel(date) {
  const utc = toUtcDate(date);
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${pad(week, 2)}`;
}

function roundHalfEven(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) {
    return floor;
  }
  if (diff > 0.5) {
    return floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

function durationSeconds(row) {
  const rawSeconds = firstNonEmpty(row, SOURCE_COLUMNS.time_spent_seconds);
  if (rawSeconds) {
    return parseIntValue(rawSeconds);
  }

  const rawMinutes = firstNonEmpty(row, SOURCE_COLUMNS.time_spent_minutes);
  if (rawMinutes) {
    const minutes = Number(rawMinutes);
    return Number.isFinite(minutes) ? roundHalfEven(minutes * 60) : 0;
  }

  return 0;
}

function resolveProjectName(row) {
  let rawProject = firstNonEmpty(row, SOURCE_COLUMNS.project_name);
  if (!rawProject) {
    rawProject = firstNonEmpty(row, SOURCE_COLUMNS.project_key);
  }
  return CONFIG.projectNameOverrides[rawProject] || rawProject;
}

function resolveCommentWorkType(row) {
  const sourceType = compactText(firstNonEmpty(row, SOURCE_COLUMNS.issue_type));
  return CONFIG.commentWorkTypeMap[sourceType] || "";
}

function resolveExportType(row) {
  const issueKey = firstNonEmpty(row, SOURCE_COLUMNS.issue_key);
  if (issueKey) {
    const override = CONFIG.activityOverrides[issueKey];
    if (override) {
      return normalizeText(override);
    }
  }

  const labelText = compactText(firstNonEmpty(row, SOURCE_COLUMNS.labels));
  if (!labelText) {
    return "";
  }

  for (const typeLabel of CONFIG.typeLabels) {
    if (labelText.includes(compactText(typeLabel))) {
      return typeLabel;
    }
  }

  return "";
}

function escapeCsv(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function rowsToCsv(rows) {
  const lines = [OUTPUT_HEADER.join(",")];
  for (const row of rows) {
    lines.push(OUTPUT_HEADER.map((key) => escapeCsv(row[key] ?? "")).join(","));
  }
  return lines.join("\r\n");
}

function setStatus(message, kind = "") {
  status.textContent = message;
  status.className = `status${kind ? ` ${kind}` : ""}`;
}

function setSelectedFileName(name) {
  selectedFile.textContent = name ? `Selected file: ${name}` : "No file selected.";
}

function renderEmptyPreview(message) {
  preview.innerHTML = `<div class="empty">${escapeHtml(message)}</div>`;
}

function renderPreview(rows) {
  if (!rows.length) {
    renderEmptyPreview("No output rows were generated.");
    return;
  }

  const previewRows = rows.slice(0, 25);
  const headCells = OUTPUT_HEADER.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const bodyRows = previewRows.map((row) => {
    const cells = OUTPUT_HEADER.map((header) => `<td>${escapeHtml(row[header])}</td>`).join("");
    return `<tr>${cells}</tr>`;
  }).join("");

  preview.innerHTML = `
    <table>
      <thead><tr>${headCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>
  `;
}

function sheetToRows(sheet) {
  const ref = sheet["!ref"];
  if (!ref) {
    return [];
  }

  const range = XLSX.utils.decode_range(ref);
  const rows = [];

  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const row = [];
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      row.push(cell ? normalizeText(XLSX.utils.format_cell(cell)) : "");
    }
    rows.push(row);
  }

  return rows;
}

function rowsFromWorkbook(workbook) {
  const rows = [];

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) {
      continue;
    }

    const table = sheetToRows(sheet);
    if (!table.length) {
      continue;
    }

    const header = table[0].map((value) => normalizeText(value));

    for (let i = 1; i < table.length; i += 1) {
      const values = table[i];
      const row = {};
      let hasValue = false;

      for (let c = 0; c < header.length; c += 1) {
        const key = header[c];
        if (!key) {
          continue;
        }

        const value = normalizeText(values[c] ?? "");
        row[key] = value;
        if (value) {
          hasValue = true;
        }
      }

      if (hasValue) {
        rows.push(row);
      }
    }
  }

  return rows;
}

async function readRowsFromFile(file) {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, {
    type: "array",
    cellDates: true,
    cellNF: true,
  });
  return rowsFromWorkbook(workbook);
}

function aggregateWorklogs(rows) {
  const aggregates = new Map();

  for (const row of rows) {
    const issueKey = firstNonEmpty(row, SOURCE_COLUMNS.issue_key);
    const startDate = parseDate(firstNonEmpty(row, SOURCE_COLUMNS.start_date));
    if (!issueKey || !startDate) {
      continue;
    }

    if (CONFIG.excludedIssueIds.has(issueKey)) {
      continue;
    }

    const author = firstNonEmpty(row, SOURCE_COLUMNS.author);
    const authorId = firstNonEmpty(row, SOURCE_COLUMNS.author_id);
    const projectKey = firstNonEmpty(row, SOURCE_COLUMNS.project_key);
    const projectName = resolveProjectName(row);
    const parentKey = firstNonEmpty(row, SOURCE_COLUMNS.parent_key);
    const workType = resolveCommentWorkType(row);
    const exportType = resolveExportType(row);

    const key = JSON.stringify([
      author,
      authorId,
      issueKey,
      dateKey(startDate),
      workType,
      exportType,
      projectKey,
      parentKey,
    ]);

    let aggregate = aggregates.get(key);
    if (!aggregate) {
      aggregate = {
        seconds: 0,
        user: author,
        userId: authorId,
        workItemId: normalizeText(issueKey),
        workItemTitle: firstNonEmpty(row, SOURCE_COLUMNS.issue_summary),
        date: dateAtMidnight(startDate),
        week: weekLabel(startDate),
        workType,
        exportType,
        comments: [],
        commentSeen: new Set(),
        project: projectName || projectKey,
        parentId: normalizeText(parentKey),
        parentTitle: firstNonEmpty(row, SOURCE_COLUMNS.parent_summary),
      };
      aggregates.set(key, aggregate);
    }

    aggregate.seconds += durationSeconds(row);

    if (!aggregate.user) {
      aggregate.user = author;
    }
    if (!aggregate.userId) {
      aggregate.userId = authorId;
    }
    if (!aggregate.workItemTitle) {
      aggregate.workItemTitle = firstNonEmpty(row, SOURCE_COLUMNS.issue_summary);
    }
    if (!aggregate.workItemId) {
      aggregate.workItemId = normalizeText(issueKey);
    }
    if (!aggregate.project) {
      aggregate.project = projectName || projectKey;
    }
    if (!aggregate.parentId && parentKey) {
      aggregate.parentId = normalizeText(parentKey);
    }
    if (!aggregate.parentTitle) {
      aggregate.parentTitle = firstNonEmpty(row, SOURCE_COLUMNS.parent_summary);
    }
    if (!aggregate.workType) {
      aggregate.workType = workType;
    }
    if (!aggregate.exportType) {
      aggregate.exportType = exportType;
    }

    const comment = firstNonEmpty(row, SOURCE_COLUMNS.comment);
    if (comment && !aggregate.commentSeen.has(comment)) {
      aggregate.commentSeen.add(comment);
      aggregate.comments.push(comment);
    }
  }

  const outputRows = [];
  for (const aggregate of aggregates.values()) {
    const comments = aggregate.comments.join(" | ");
    const minutes = aggregate.seconds ? String(roundHalfEven(aggregate.seconds / 60)) : "0";
    const workType = normalizeText(aggregate.workType).toUpperCase();
    const commentText = workType && comments ? `${workType}: ${comments}` : (workType || comments);

    outputRows.push({
      Minutes: minutes,
      User: normalizeText(aggregate.user),
      "User Id": normalizeText(aggregate.userId),
      "Work Item Id": normalizeText(aggregate.workItemId),
      "Work Item Title": normalizeText(aggregate.workItemTitle),
      Date: normalizeText(aggregate.date),
      Week: normalizeText(aggregate.week),
      Type: normalizeText(aggregate.exportType),
      Comment: commentText,
      Project: normalizeText(aggregate.project),
      "Parent Id": normalizeText(aggregate.parentId),
      "Parent Title": normalizeText(aggregate.parentTitle),
    });
  }

  return outputRows;
}

function downloadText(text, filename) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function resetOutput() {
  state.csvText = "";
  state.outputRows = [];
  downloadBtn.disabled = true;
  renderEmptyPreview("Run the parser to see output here.");
}

function clearSelection() {
  fileInput.value = "";
  state.fileName = "";
  setSelectedFileName("");
  resetOutput();
  setStatus("Ready.");
}

function handleFileChange() {
  const file = fileInput.files[0];
  if (!file) {
    clearSelection();
    return;
  }

  state.fileName = file.name;
  setSelectedFileName(file.name);
  resetOutput();
  setStatus(`Loaded ${file.name}.`);
}

async function processSelection() {
  if (!window.XLSX) {
    setStatus("SheetJS did not load. Reload the page with internet access.", "error");
    return;
  }

  const file = fileInput.files[0];
  if (!file) {
    setStatus("Choose one .xlsx file first.", "error");
    return;
  }

  processBtn.disabled = true;
  downloadBtn.disabled = true;
  setStatus("Processing file...");

  try {
    const sourceRows = await readRowsFromFile(file);
    const outputRows = aggregateWorklogs(sourceRows);

    state.outputRows = outputRows;
    state.csvText = rowsToCsv(outputRows);

    if (!outputRows.length) {
      state.csvText = "";
      renderEmptyPreview("No matching worklog rows were found.");
      setStatus("No matching worklog rows were found in the file.", "error");
      return;
    }

    renderPreview(outputRows);
    downloadBtn.disabled = false;
    setStatus(`Ready. Generated ${outputRows.length} row${outputRows.length === 1 ? "" : "s"}.`, "ok");
  } catch (error) {
    state.csvText = "";
    state.outputRows = [];
    renderEmptyPreview("No output rows were generated.");
    setStatus(`Processing failed: ${error && error.message ? error.message : String(error)}`, "error");
  } finally {
    processBtn.disabled = false;
  }
}

fileInput.addEventListener("change", handleFileChange);
processBtn.addEventListener("click", processSelection);
downloadBtn.addEventListener("click", () => {
  if (!state.csvText) {
    setStatus("There is no CSV to download yet.", "error");
    return;
  }
  downloadText(state.csvText, "tims-import.csv");
});
clearBtn.addEventListener("click", clearSelection);

if (!window.XLSX) {
  setStatus("SheetJS is still loading. If this stays on screen, reload with internet access.", "error");
}
