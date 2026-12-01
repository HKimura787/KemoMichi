export type ControlType =
  | "File" | "RelativePath" | "DateTime" | "DeleteFlag"
  | "Counter" | "FixedChoice" | "MultiChoice" | "Flag" | "Note" | "MultiLine" | "AlphaNumeric"
  | "IntegerAny" | "IntegerPositive" | "DecimalAny" | "DecimalPositive" | "DateTime_" | "Date_" | "Time_";

export interface Control {
  id: number;
  controlOrder: number;
  spreadsheetOrder: number;
  type: ControlType;
  defaultValue: string;
  label: string;
  dataLabel: string;
  tooltip: string;
  visible: boolean;
  choices: string[];
  includeEmptyChoice: boolean;
  exportToCsv: boolean;
  width: string;
  copyable: boolean;
  standard: boolean;
}

export interface TemplateDraft {
  name: string;
  revision: string;
  controls: Control[];
}

export interface TemplatePreview {
  path: string;
  revision: string;
  controls: Control[];
  suggestedName: string;
}

export interface TemplateConfirmation extends TemplateDraft {
  templatePath: string;
  ddbPath: string;
}

export interface Row {
  id: number;
  values: Record<string, string>;
}

export interface PaletteItem {
  displayName?: string;
  flag: string;
  counter: string | null;
  key: string;
}

export interface Palette {
  items: PaletteItem[];
  inactiveItems?: PaletteItem[];
  single: boolean;
}

export interface EventColumns {
  speciesName: string | null;
  individual: string | null;
  entry: string | null;
  exit: string | null;
  exitFile: string | null;
  startInside: string | null;
  endInside: string | null;
  duration: string | null;
  writeSpecies: boolean;
  continuityGap: number;
}

export interface RecentProject {
  path: string;
  name: string;
  total: number;
  at: number;
  readOnly?: boolean;
  position?: ReviewPosition | null;
}

export interface ReviewPosition {
  ordinal?: number;
  visible?: number;
  fileId: number;
  frame: number;
  filter: Filter;
  view: "viewer" | "grid" | "table";
}

export interface HistoryAction {
  id: string;
  kind: "edit" | "start" | "end" | "update" | "reopen" | "delete";
  count: number;
  eventId?: number;
  fields?: string[];
  fileIds: number[];
}

export interface HistoryState {
  canUndo: boolean;
  canRedo: boolean;
  undoAction: HistoryAction | null;
  redoAction: HistoryAction | null;
}

export interface Project extends HistoryState {
  path: string;
  root: string;
  name: string;
  readOnly: boolean;
  readOnlyReason: string;
  version: string;
  standard: string;
  controls: Control[];
  total: number;
  hasRecognitions: boolean;
  settings: { buttonNames?: Record<string, string>; palette?: Palette; bboxThreshold?: number; reviewPosition?: ReviewPosition; [key: string]: unknown };
  lockedColumns: string[];
  eventColumns: EventColumns;
  duplicates: Record<string, number>;
  categories: { detection: Record<string, string>; classification: Record<string, string> };
  folders: { path: string; count: number }[];
  templatePath: string | null;
}

export interface Detection {
  id: number;
  category: string;
  conf: number;
  bbox: [number, number, number, number];
  classification: string | null;
  classificationConf: number | null;
  frame: number | null;
  frameRate: number | null;
}

/** One animal's stay in the focal area, entry to exit, possibly across several files. */
export interface RestEvent {
  id: number;
  species: string;
  individual: string;
  note: string;
  start_file_id: number;
  start_frame: number | null;
  start_inside: boolean;
  end_file_id: number | null;
  end_frame: number | null;
  end_inside: boolean;
  open: boolean;
  startFile: string;
  startFolder: string;
  startDateTime: string;
  endFile: string;
  endFolder: string;
  endDateTime: string;
  entrySeconds: string | null;
  exitSeconds: string | null;
  sameFile: boolean;
  durationSeconds: string | null;
}

export interface FileDetail extends Row {
  detections: Detection[];
  markers: Record<string, [number, number][]>;
  fileRest?: { start_seconds: string; end_seconds: string; duration_seconds: string; interval_count: number } | null;
  events: RestEvent[];
  sameFileRows: number[];
  duplicateOf: number | null;
  kind: "image" | "video";
  exists: boolean;
  recordIndex?: number;
  recordTotal?: number;
}

export interface VideoInfo {
  available: boolean;
  codec?: string;
  width?: number;
  height?: number;
  frameRate?: number | null;
  exactTimes?: boolean;
  frameTimes?: number[];
}

export type ShapeKind = "line" | "triangle" | "rect" | "polygon" | "circle";

export interface Guide {
  id: string;
  shape: ShapeKind;
  points: [number, number][];
  name: string;
  color: string;
  width: number;
}

export interface ColorAdjust {
  brightness: number; // 1 = unchanged
  contrast: number;
  saturation: number;
  gamma: number;
  grayscale: boolean;
}

export interface Filter {
  folder?: string;
  deleted?: boolean | null;
  anyTrue?: string[];
  allFalse?: string[];
  text?: string;
  detection?: { category: string; minConf: number } | null;
}

export interface Info {
  desktopHistory?: boolean;
  version: string;
  serverMode: boolean;
  host: string;
  startFolders: { name: string; path: string }[];
  ffmpeg: boolean;
  projectOpen: boolean;
}
