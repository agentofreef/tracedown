// Inline SVG icons. Monoline icons inherit `currentColor` and scale to 1em so
// the surrounding text controls their size. No emoji anywhere (project rule).

const line = (paths: string) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

export const icImport = line(
  '<path d="M12 3v10"/><path d="m8 9 4 4 4-4"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'
);

export const icFolderPlus = line(
  '<path d="M4 6a1 1 0 0 1 1-1h3.5l2 2H19a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6z"/><path d="M12 11v5"/><path d="M9.5 13.5h5"/>'
);

export const icLibrary = line(
  '<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 12.5 9 5 9-5"/>'
);

export const icArchive = line(
  '<path d="M4 8h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V8z"/><path d="M3.2 8 5 4.4h14L20.8 8z"/><path d="M9.5 12h5"/>'
);

export const icChevron = line('<path d="m9 6 6 6-6 6"/>');

export const icSearch = line('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>');

export const icGraph = line(
  '<circle cx="6" cy="7" r="2.1"/><circle cx="18" cy="6" r="2.1"/><circle cx="13" cy="18" r="2.1"/><path d="m8 7.4 7.9-1M7.4 8.9l4.5 7.2M15.7 7.8l-2.4 8.1"/>'
);

// 未整理 — an inbox tray (incoming / unsorted).
export const icInbox = line(
  '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>'
);

// 整理 — a folder with a check mark (sorted / organized).
export const icOrganized = line(
  '<path d="M4 6a1 1 0 0 1 1-1h3.5l2 2H19a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6z"/><path d="m9 13 2 2 4-4"/>'
);

export const icFile = line(
  '<path d="M6 3h7l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M13 3v5h5"/>'
);

export const icFolder = line(
  '<path d="M4 6a1 1 0 0 1 1-1h3.5l2 2H19a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6z"/>'
);

export const icFolderImport = line(
  '<path d="M4 6a1 1 0 0 1 1-1h3.5l2 2H19a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6z"/><path d="M12 9.5v5"/><path d="m9.5 12 2.5 2.5 2.5-2.5"/>'
);

export const icRefresh = line(
  '<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/><path d="M20.5 4v4.2h-4.2"/>'
);

export const icHistory = line(
  '<path d="M3.5 12a8.5 8.5 0 1 0 2.7-6.2L3.5 8"/><path d="M3.5 4v4.2h4.2"/><path d="M12 8v4.3l3 1.8"/>'
);

export const icExpand = line(
  '<path d="M9 4H5a1 1 0 0 0-1 1v4"/><path d="M15 4h4a1 1 0 0 1 1 1v4"/><path d="M9 20H5a1 1 0 0 1-1-1v-4"/><path d="M15 20h4a1 1 0 0 0 1-1v-4"/>'
);

export const icSettings = line(
  '<circle cx="12" cy="12" r="3"/><path d="M19.4 13.5a1.6 1.6 0 0 0 .32 1.77l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.6 1.6 0 0 0-2.73 1.13V21a2 2 0 0 1-4 0v-.1a1.6 1.6 0 0 0-2.73-1.13l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.6 1.6 0 0 0 4.6 13.5a1.6 1.6 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.6 1.6 0 0 0 1.5-1.5 1.6 1.6 0 0 0-.32-1.77l-.06-.06A2 2 0 1 1 7.05 2.5l.06.06A1.6 1.6 0 0 0 9 3.07V3a2 2 0 0 1 4 0v.1a1.6 1.6 0 0 0 2.73 1.13l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.6 1.6 0 0 0 20.93 9H21a2 2 0 0 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/>'
);

// Collapse the sidebar to an icon rail (panel-left with a left chevron).
export const icPanelCollapse = line(
  '<rect x="3" y="4" width="18" height="16" rx="1.5"/><line x1="9" y1="4" x2="9" y2="20"/><path d="m16 9-3 3 3 3"/>'
);

// Expand the sidebar back to full width (panel-left with a right chevron).
export const icPanelExpand = line(
  '<rect x="3" y="4" width="18" height="16" rx="1.5"/><line x1="9" y1="4" x2="9" y2="20"/><path d="m13 9 3 3-3 3"/>'
);

// Collapse all folders (two chevrons pointing toward the center).
export const icCollapseAll = line('<path d="m7 5 5 5 5-5"/><path d="m7 19 5-5 5 5"/>');

// Toggle the middle file-list column (two-pane panel).
export const icColumns = line(
  '<rect x="3" y="4" width="18" height="16" rx="1.5"/><line x1="10" y1="4" x2="10" y2="20"/>'
);

// Larger marks (own sizing class).
export const dropMark = `<svg class="drop-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7.5 11 4.5 4.5 4.5-4.5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>`;

/**
 * Tracedown brand mark: an industrial dark square holding a git-branch graph
 * (a trunk with two commits and a branch merging in). Reads unambiguously as
 * "git". Knockout marks use theme variables so the logo flips black/white with
 * the active mode.
 */
export const brandMark = `<svg class="brand-mark" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
  <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="var(--logo-fg)"/>
  <g stroke="var(--logo-bg)" stroke-width="1.8" fill="none" stroke-linecap="round">
    <line x1="8.5" y1="7" x2="8.5" y2="17"/>
    <path d="M16 9a7 7 0 0 1-5.5 8"/>
  </g>
  <circle cx="8.5" cy="7" r="2" fill="var(--logo-bg)"/>
  <circle cx="16" cy="7" r="2" fill="var(--logo-bg)"/>
  <circle cx="8.5" cy="17" r="2" fill="var(--logo-bg)"/>
</svg>`;
