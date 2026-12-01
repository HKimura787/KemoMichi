const shapes = {
  settings: <><path d="m10 3 .5-1h3l.5 2 1.7.9 1.9-.6 2 2.2-.9 1.8.7 1.8 2.1.6v3l-2.1.6-.7 1.8.9 1.8-2 2.2-1.9-.6-1.7.9-.5 2h-3l-.5-2-1.7-.9-1.9.6-2-2.2.9-1.8-.7-1.8-2.1-.6v-3l2.1-.6.7-1.8-.9-1.8 2-2.2 1.9.6 1.7-.9z"/><circle cx="12" cy="12" r="3.3"/></>,
  undo: <path d="m8 4-5 5 5 5M4 9h9a7 7 0 0 1 7 7v3"/>,
  redo: <path d="m16 4 5 5-5 5m4-5h-9a7 7 0 0 0-7 7v3"/>,
  previous: <path d="m14.5 5-7 7 7 7"/>,
  next: <path d="m9.5 5 7 7-7 7"/>,
};

export function ActionIcon({ name, size = 20 }: { name: keyof typeof shapes; size?: number }) {
  return <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"
    className="action-icon">{shapes[name]}</svg>;
}
