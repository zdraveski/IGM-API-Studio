const SVG_NS = 'http://www.w3.org/2000/svg'

export type IconName =
  | 'undo'
  | 'redo'
  | 'close'
  | 'chevronRight'
  | 'chevronDown'
  | 'chevronUp'
  | 'check'
  | 'statusOk'
  | 'statusErr'
  | 'moreHorizontal'
  | 'sparkle'
  | 'sparkles'
  | 'shieldCheck'
  | 'eye'
  | 'eyeOff'
  | 'help'
  | 'refresh'
  | 'plus'
  | 'arrowUp'
  | 'arrowDown'
  | 'arrowRight'
  | 'arrowLeft'
  | 'arrowLeftRight'
  | 'search'
  | 'spinner'
  | 'lock'
  | 'alert'
  | 'key'
  | 'shield'
  | 'terminal'
  | 'folder'
  | 'folderOpen'
  | 'file'
  | 'fileCheck'
  | 'pin'
  | 'filter'
  | 'radio'
  | 'table'
  | 'command'
  | 'certificate'
  | 'download'
  | 'upload'
  | 'layers'
  | 'copy'
  | 'code'
  | 'play'
  | 'alertTriangle'
  | 'checkCircle'
  | 'xCircle'
  | 'unlock'
  | 'globe'
  | 'clock'
  | 'server'
  | 'sliders'
  | 'list'
  | 'braces'
  | 'brackets'
  | 'flask'
  | 'gitCompare'
  | 'gauge'
  | 'bookOpen'
  | 'zap'
  | 'activity'
  | 'cookie'
  | 'webhook'
  | 'proxy'
  | 'send'
  | 'splitHorizontal'
  | 'splitVertical'
  | 'maximize'
  | 'tree'
  | 'hash'
  | 'compass'
  | 'trash'
  | 'edit'
  | 'externalLink'
  | 'info'
  | 'bug'
  | 'rocket'
  | 'cpu'
  | 'database'
  | 'wifi'
  | 'plug'
  | 'cloud'
  | 'graphql'
  | 'grpc'
  | 'mcp'
  | 'http'

interface IconDef {
  paths: string[]
  spin?: boolean
}

const ICONS: Record<IconName, IconDef> = {
  undo: {
    paths: ['M3.5 6.5H10a3.5 3.5 0 1 1 0 7H7', 'M6 4L3.5 6.5L6 9']
  },
  redo: {
    paths: ['M12.5 6.5H6a3.5 3.5 0 1 0 0 7h3', 'M10 4l2.5 2.5L10 9']
  },
  close: {
    paths: ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7']
  },
  chevronRight: {
    paths: ['M6 4l4 4-4 4']
  },
  chevronDown: {
    paths: ['M4 6l4 4 4-4']
  },
  chevronUp: {
    paths: ['M4 10l4-4 4 4']
  },
  check: {
    paths: ['M3.5 8.5l3 3 6-6.5']
  },
  statusOk: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M5.5 8.2l1.8 1.8 3.2-3.5']
  },
  statusErr: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M6 6l4 4', 'M10 6l-4 4']
  },
  moreHorizontal: {
    paths: [
      'M3.5 8a.75.75 0 1 0 0 .01',
      'M8 8a.75.75 0 1 0 0 .01',
      'M12.5 8a.75.75 0 1 0 0 .01'
    ]
  },
  sparkle: {
    paths: ['M8 2l1.4 4.1L13.5 7.5l-4.1 1.4L8 13l-1.4-4.1L2.5 7.5l4.1-1.4L8 2Z']
  },
  sparkles: {
    paths: [
      'M6.5 2.2l1.1 3.2 3.2 1.1-3.2 1.1-1.1 3.2-1.1-3.2-3.2-1.1 3.2-1.1 1.1-3.2Z',
      'M12 9.5l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6.6-1.7Z'
    ]
  },
  shieldCheck: {
    paths: [
      'M8 2L3.5 3.8v3.7c0 3 1.9 5.3 4.5 6.5 2.6-1.2 4.5-3.5 4.5-6.5V3.8L8 2Z',
      'M5.8 8.1l1.5 1.5 3-3.1'
    ]
  },
  eye: {
    paths: [
      'M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Z',
      'M8 9.75A1.75 1.75 0 1 0 8 6.25a1.75 1.75 0 0 0 0 3.5Z'
    ]
  },
  eyeOff: {
    paths: [
      'M2.5 2.5l11 11',
      'M6.5 6.6A1.75 1.75 0 0 0 9.4 9.5',
      'M4.5 4.7C3 5.8 2 8 2 8s2.2 4 6 4c1.2 0 2.3-.3 3.2-.9',
      'M13.5 10.2C14.3 9.2 14.8 8 14.8 8s-2.2-4-6.8-4c-.6 0-1.2.1-1.7.2'
    ]
  },
  help: {
    paths: [
      'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z',
      'M6.3 6.3a1.8 1.8 0 0 1 3.4.7c0 1.2-1.7 1.5-1.7 2.4',
      'M8 11.75h.01'
    ]
  },
  refresh: {
    paths: ['M13 8a5 5 0 1 1-1.4-3.5L13 6', 'M13 3v3h-3']
  },
  plus: {
    paths: ['M8 3.5v9', 'M3.5 8h9']
  },
  arrowUp: {
    paths: ['M8 12.5v-9', 'M4.5 7L8 3.5 11.5 7']
  },
  arrowDown: {
    paths: ['M8 3.5v9', 'M4.5 9L8 12.5 11.5 9']
  },
  arrowRight: {
    paths: ['M3.5 8h9', 'M9 4.5L12.5 8 9 11.5']
  },
  arrowLeft: {
    paths: ['M12.5 8h-9', 'M7 4.5L3.5 8 7 11.5']
  },
  arrowLeftRight: {
    paths: ['M3 5.5h10', 'M10.5 3L13 5.5 10.5 8', 'M13 10.5H3', 'M5.5 8L3 10.5 5.5 13']
  },
  search: {
    paths: ['M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z', 'M10.4 10.4L13.5 13.5']
  },
  spinner: {
    paths: ['M8 2.5a5.5 5.5 0 1 1-4.8 2.8'],
    spin: true
  },
  lock: {
    paths: [
      'M4.5 7.5h7a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z',
      'M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2'
    ]
  },
  alert: {
    paths: ['M8 2.5l5.8 10.5H2.2L8 2.5Z', 'M8 6.5v3', 'M8 11.4h.01']
  },
  key: {
    paths: [
      'M5.25 13.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5Z',
      'M7.2 8.8L13.5 2.5',
      'M11 5l1.5 1.5',
      'M12.5 3.5l1.5 1.5'
    ]
  },
  shield: {
    paths: ['M8 2L3.5 3.8v3.7c0 3 1.9 5.3 4.5 6.5 2.6-1.2 4.5-3.5 4.5-6.5V3.8L8 2Z']
  },
  terminal: {
    paths: [
      'M3 3.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z',
      'M4.75 6.5L6.75 8.5L4.75 10.5',
      'M8.25 10.5h3'
    ]
  },
  folder: {
    paths: [
      'M2.5 4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-7Z'
    ]
  },
  folderOpen: {
    paths: [
      'M2.5 11.5v-7a1 1 0 0 1 1-1h2.8l1.2 1.5h4a1 1 0 0 1 1 1v1',
      'M2.5 11.5l1.3-4.2a1 1 0 0 1 .95-.7h8.3a.8.8 0 0 1 .76 1.05l-1.15 3.85a1 1 0 0 1-.96.7H3.5a1 1 0 0 1-1-1Z'
    ]
  },
  file: {
    paths: [
      'M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z',
      'M9 2.5v3h3'
    ]
  },
  fileCheck: {
    paths: [
      'M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z',
      'M9 2.5v3h3',
      'M5.75 9.75l1.5 1.5 3-3'
    ]
  },
  pin: {
    paths: ['M5.5 2.5h5', 'M6.5 2.5v4l-2 2.5h7l-2-2.5v-4', 'M8 9v4.5']
  },
  filter: {
    paths: ['M2.5 3.5h11L9.5 8v4l-3 1.5V8L2.5 3.5Z']
  },
  radio: {
    paths: [
      'M8 8.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z',
      'M5.8 10.2a3.1 3.1 0 0 1 0-4.4',
      'M10.2 5.8a3.1 3.1 0 0 1 0 4.4',
      'M3.7 12.3a6.1 6.1 0 0 1 0-8.6',
      'M12.3 3.7a6.1 6.1 0 0 1 0 8.6'
    ]
  },
  table: {
    paths: [
      'M3 3.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z',
      'M2 6.5h12',
      'M6 6.5v6',
      'M10 6.5v6'
    ]
  },
  command: {
    paths: [
      'M6 6h4v4H6V6Z',
      'M6 6V4.25a1.75 1.75 0 1 0-1.75 1.75H6',
      'M10 6V4.25a1.75 1.75 0 1 1 1.75 1.75H10',
      'M10 10v1.75a1.75 1.75 0 1 0 1.75-1.75H10',
      'M6 10v1.75a1.75 1.75 0 1 1-1.75-1.75H6'
    ]
  },
  certificate: {
    paths: [
      'M8 9.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
      'M6 9l-.8 4.5L8 12l2.8 1.5L10 9'
    ]
  },
  download: {
    paths: [
      'M8 2.5v7.5',
      'M5 7.5L8 10.5L11 7.5',
      'M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1'
    ]
  },
  upload: {
    paths: [
      'M8 10.5V3',
      'M5 6l3-3 3 3',
      'M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1'
    ]
  },
  layers: {
    paths: [
      'M8 2.5L2.5 5.5L8 8.5L13.5 5.5L8 2.5Z',
      'M2.5 8.2L8 11.2L13.5 8.2',
      'M2.5 10.9L8 13.9L13.5 10.9'
    ]
  },
  copy: {
    paths: [
      'M6 6h6.5a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z',
      'M3.5 10H3a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V4'
    ]
  },
  code: {
    paths: ['M5.5 4.5L2 8l3.5 3.5', 'M10.5 4.5L14 8l-3.5 3.5', 'M9 3.5L7 12.5']
  },
  play: {
    paths: ['M4.5 3.2L12.5 8l-8 4.8V3.2Z']
  },
  alertTriangle: {
    paths: ['M8 2.5l5.8 10.5H2.2L8 2.5Z', 'M8 6.5v3', 'M8 11.4h.01']
  },
  checkCircle: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M5.5 8.2l1.8 1.8 3.2-3.5']
  },
  xCircle: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M6 6l4 4', 'M10 6l-4 4']
  },
  unlock: {
    paths: [
      'M4.5 7.5h7a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Z',
      'M5.5 7.5V5.5a2.5 2.5 0 0 1 4.75-1.1'
    ]
  },
  globe: {
    paths: [
      'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z',
      'M2.3 8h11.4',
      'M8 2c1.8 1.7 2.6 3.8 2.6 6s-.8 4.3-2.6 6c-1.8-1.7-2.6-3.8-2.6-6S6.2 3.7 8 2Z'
    ]
  },
  clock: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M8 5v3.2l2.2 1.3']
  },
  server: {
    paths: [
      'M2.5 3.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3Z',
      'M2.5 9.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3Z',
      'M5 5h.01',
      'M5 11h.01'
    ]
  },
  sliders: {
    paths: [
      'M2.5 4.5h3',
      'M8.5 4.5h5',
      'M7 3v3',
      'M2.5 8h7',
      'M12.5 8h1',
      'M11 6.5v3',
      'M2.5 11.5h2',
      'M7.5 11.5h6',
      'M6 10v3'
    ]
  },
  list: {
    paths: ['M2.5 4.5h.01', 'M5.5 4.5h8', 'M2.5 8h.01', 'M5.5 8h8', 'M2.5 11.5h.01', 'M5.5 11.5h8']
  },
  braces: {
    paths: [
      'M5.5 3c-1.2 0-1.5.7-1.5 1.8v1.7c0 .8-.5 1.5-1.5 1.5 1 0 1.5.7 1.5 1.5v1.7c0 1.1.3 1.8 1.5 1.8',
      'M10.5 3c1.2 0 1.5.7 1.5 1.8v1.7c0 .8.5 1.5 1.5 1.5-1 0-1.5.7-1.5 1.5v1.7c0 1.1-.3 1.8-1.5 1.8'
    ]
  },
  brackets: {
    paths: ['M5.5 3H3.5v10h2', 'M10.5 3h2v10h-2']
  },
  flask: {
    paths: [
      'M6 2.5h4',
      'M6.5 2.5v3.8L3.4 11.8a1.2 1.2 0 0 0 1 1.7h7.2a1.2 1.2 0 0 0 1-1.7L9.5 6.3V2.5',
      'M4.8 9.5h6.4'
    ]
  },
  gitCompare: {
    paths: [
      'M4.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
      'M11.5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
      'M4.5 5.5v4.5a2 2 0 0 0 2 2H8',
      'M6.5 10.5L8 12l-1.5 1.5',
      'M11.5 10.5V6a2 2 0 0 0-2-2H8',
      'M9.5 2.5L8 4l1.5 1.5'
    ]
  },
  gauge: {
    paths: [
      'M3 11.5a5.5 5.5 0 1 1 10 0',
      'M8 10l2.8-2.8',
      'M8 10.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z'
    ]
  },
  bookOpen: {
    paths: [
      'M8 4.2c-1.4-1-3.3-1.2-5.5-.9v8.5c2.2-.3 4.1 0 5.5 1 1.4-1 3.3-1.3 5.5-1V3.3c-2.2-.3-4.1-.1-5.5.9Z',
      'M8 4.2v8.6'
    ]
  },
  zap: {
    paths: ['M9 2L3.5 9h4.3L7 14l5.5-7H8.2L9 2Z']
  },
  activity: {
    paths: ['M2 8.5h2.4l1.7-4.5 2.6 8 1.9-5 1 1.5H14']
  },
  cookie: {
    paths: [
      'M13.5 8.2A5.5 5.5 0 1 1 7.8 2.5a2.2 2.2 0 0 0 2.7 2.7 2.2 2.2 0 0 0 3 3Z',
      'M6 7h.01',
      'M9.5 10.5h.01',
      'M6.5 10.5h.01'
    ]
  },
  webhook: {
    paths: [
      'M9.5 5.2a2.2 2.2 0 1 0-3 2l-2 3.4',
      'M4.5 10.6a2.2 2.2 0 1 0 2.5 2.9h4',
      'M11 13.5a2.2 2.2 0 1 0 .5-4.3l-2-3.4'
    ]
  },
  proxy: {
    paths: [
      'M2 8h3.5',
      'M10.5 8H14',
      'M12 6l2 2-2 2',
      'M8 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
      'M8 2.5v3',
      'M8 10.5v3'
    ]
  },
  send: {
    paths: ['M13.8 2.2L2.2 6.8l4.4 2.1 2.1 4.4 5.1-11.1Z', 'M6.6 8.9L13.8 2.2']
  },
  splitHorizontal: {
    paths: [
      'M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
      'M8 3v10'
    ]
  },
  splitVertical: {
    paths: [
      'M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z',
      'M2 8h12'
    ]
  },
  maximize: {
    paths: ['M3 6V3h3', 'M13 6V3h-3', 'M3 10v3h3', 'M13 10v3h-3']
  },
  tree: {
    paths: [
      'M4 3v8.5',
      'M4 5.5h3.5',
      'M4 10h3.5',
      'M7.5 4h5v3h-5V4Z',
      'M7.5 8.5h5v3h-5v-3Z'
    ]
  },
  hash: {
    paths: ['M3 6h10', 'M3 10h10', 'M6.5 2.5l-1 11', 'M10.5 2.5l-1 11']
  },
  compass: {
    paths: [
      'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z',
      'M10.4 5.6L9.1 9.1 5.6 10.4 6.9 6.9 10.4 5.6Z'
    ]
  },
  trash: {
    paths: [
      'M3 4.5h10',
      'M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5',
      'M4.5 4.5l.7 8.2a1 1 0 0 0 1 .8h3.6a1 1 0 0 0 1-.8l.7-8.2'
    ]
  },
  edit: {
    paths: ['M10.8 2.8a1.4 1.4 0 0 1 2 2L5.6 12l-2.8.8.8-2.8 7.2-7.2Z']
  },
  externalLink: {
    paths: [
      'M9.5 3H13v3.5',
      'M7 9l6-6',
      'M12 8.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5'
    ]
  },
  info: {
    paths: ['M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z', 'M8 7.5v3.5', 'M8 5.25h.01']
  },
  bug: {
    paths: [
      'M5.5 6.5h5v4a2.5 2.5 0 0 1-5 0v-4Z',
      'M6.5 6.5V5a1.5 1.5 0 0 1 3 0v1.5',
      'M3 7.5h2.5',
      'M10.5 7.5H13',
      'M3 10.5h2.5',
      'M10.5 10.5H13',
      'M5.5 4L4 2.5',
      'M10.5 4L12 2.5'
    ]
  },
  rocket: {
    paths: [
      'M8 2.2c2.4 1.2 3.5 3.6 3.5 6.3l-2 2h-3l-2-2c0-2.7 1.1-5.1 3.5-6.3Z',
      'M6.5 10.5L5.5 13l2.5-1 2.5 1-1-2.5',
      'M8 6.8h.01'
    ]
  },
  cpu: {
    paths: [
      'M5 5h6v6H5V5Z',
      'M6.5 2.5V5',
      'M9.5 2.5V5',
      'M6.5 11v2.5',
      'M9.5 11v2.5',
      'M2.5 6.5H5',
      'M2.5 9.5H5',
      'M11 6.5h2.5',
      'M11 9.5h2.5'
    ]
  },
  database: {
    paths: [
      'M8 5.5c3 0 5-.9 5-2s-2-2-5-2-5 .9-5 2 2 2 5 2Z',
      'M3 3.5v9c0 1.1 2 2 5 2s5-.9 5-2v-9',
      'M3 8c0 1.1 2 2 5 2s5-.9 5-2'
    ]
  },
  wifi: {
    paths: [
      'M8 12.25a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z',
      'M5.5 9.7a3.6 3.6 0 0 1 5 0',
      'M3.2 7.4a6.8 6.8 0 0 1 9.6 0'
    ]
  },
  plug: {
    paths: [
      'M6 2.5v3',
      'M10 2.5v3',
      'M4.5 5.5h7v2.2a3.5 3.5 0 0 1-7 0V5.5Z',
      'M8 11.2v2.3'
    ]
  },
  cloud: {
    paths: ['M4.8 12.5h6.7a2.5 2.5 0 0 0 .4-4.95A3.8 3.8 0 0 0 4.6 6.4 2.7 2.7 0 0 0 4.8 12.5Z']
  },
  graphql: {
    paths: [
      'M8 2.2l5 2.9v5.8l-5 2.9-5-2.9V5.1l5-2.9Z',
      'M8 2.2l5 8.7H3L8 2.2Z'
    ]
  },
  grpc: {
    paths: [
      'M2.5 5.5h8.5',
      'M8.5 3L11 5.5 8.5 8',
      'M13.5 10.5H5',
      'M7.5 8L5 10.5 7.5 13'
    ]
  },
  mcp: {
    paths: [
      'M8 9.4a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8Z',
      'M8 4a1.1 1.1 0 1 0 0-2.2A1.1 1.1 0 0 0 8 4Z',
      'M3.5 12.8a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Z',
      'M12.5 12.8a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Z',
      'M8 4v2.6',
      'M6.8 8.9l-2.4 1.9',
      'M9.2 8.9l2.4 1.9'
    ]
  },
  http: {
    paths: [
      'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z',
      'M2.3 8h11.4',
      'M8 2c1.8 1.7 2.6 3.8 2.6 6s-.8 4.3-2.6 6c-1.8-1.7-2.6-3.8-2.6-6S6.2 3.7 8 2Z'
    ]
  }
}

export function createIcon(name: IconName, size = 14, className = ''): SVGSVGElement {
  const def = ICONS[name]
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.classList.add('as-icon')
  if (def.spin) svg.classList.add('as-spin')
  if (className) {
    for (const c of className.split(/\s+/).filter(Boolean)) svg.classList.add(c)
  }
  for (const d of def.paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

/**
 * Crisp geometric `{ ⚡ • }` SVG brand mark mirroring `images/icon.png`
 * using CSS theme tokens so it maintains strong contrast in Dark & Light modes.
 */
export function createBrandMark(size = 20): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 32 32')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.classList.add('as-icon', 'as-brand-mark')

  const tile = document.createElementNS(SVG_NS, 'rect')
  tile.setAttribute('x', '1.25')
  tile.setAttribute('y', '1.25')
  tile.setAttribute('width', '29.5')
  tile.setAttribute('height', '29.5')
  tile.setAttribute('rx', '7.5')
  tile.setAttribute('fill', 'var(--as-surface-inset)')
  tile.setAttribute('stroke', 'var(--as-border)')
  tile.setAttribute('stroke-width', '1.5')
  svg.append(tile)

  // Left & right curly braces `{ }`
  for (const d of [
    'M11 8.5c-1.8 0-2.5 1-2.5 2.7v2.4c0 1.2-.8 2.4-2.2 2.4 1.4 0 2.2 1.2 2.2 2.4v2.4c0 1.7.7 2.7 2.5 2.7',
    'M21 8.5c1.8 0 2.5 1 2.5 2.7v2.4c0 1.2.8 2.4 2.2 2.4-1.4 0-2.2 1.2-2.2 2.4v2.4c0 1.7-.7 2.7-2.5 2.7'
  ]) {
    const brace = document.createElementNS(SVG_NS, 'path')
    brace.setAttribute('d', d)
    brace.setAttribute('stroke', 'var(--as-fg)')
    brace.setAttribute('stroke-width', '2.1')
    brace.setAttribute('stroke-linecap', 'round')
    brace.setAttribute('stroke-linejoin', 'round')
    svg.append(brace)
  }

  // Central lightning bolt `⚡`
  const bolt = document.createElementNS(SVG_NS, 'path')
  bolt.setAttribute('d', 'M17.4 7.5L11.8 17h4.2l-1.3 7.5L20.3 15h-4.1l1.2-7.5Z')
  bolt.setAttribute('fill', 'var(--as-primary)')
  bolt.setAttribute('stroke', 'var(--as-primary)')
  bolt.setAttribute('stroke-width', '0.8')
  bolt.setAttribute('stroke-linejoin', 'round')
  svg.append(bolt)

  // Live emerald status dot `•`
  const dot = document.createElementNS(SVG_NS, 'circle')
  dot.setAttribute('cx', '20.4')
  dot.setAttribute('cy', '10.6')
  dot.setAttribute('r', '2.35')
  dot.setAttribute('fill', 'var(--as-ok)')
  svg.append(dot)

  return svg
}

/**
 * Detects macOS / Apple platforms safely in browser and non-DOM contexts.
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
  const plat = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || ''
  return /mac|iphone|ipad|ipod/i.test(plat)
}

/**
 * Formats a platform-agnostic shortcut string (e.g. `'Mod+K'`, `'Mod+Enter'`,
 * `'Mod+Shift+W'`) into OS-native display notation (`'⌘K'` / `'Ctrl+K'`).
 */
export function formatShortcut(combo: string): string {
  const mac = isMacPlatform()
  const rawParts = combo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  if (rawParts.length === 0) return combo

  const mapped = rawParts.map((part) => {
    const low = part.toLowerCase()
    if (low === 'mod' || low === 'cmdorctrl' || low === 'meta') return mac ? '⌘' : 'Ctrl'
    if (low === 'ctrl' || low === 'control') return mac ? '⌃' : 'Ctrl'
    if (low === 'alt' || low === 'option') return mac ? '⌥' : 'Alt'
    if (low === 'shift') return mac ? '⇧' : 'Shift'
    if (low === 'enter' || low === 'return') return mac ? '↵' : 'Enter'
    if (low === 'esc' || low === 'escape') return 'Esc'
    if (low === 'backspace') return mac ? '⌫' : 'Backspace'
    if (low === 'up' || low === 'arrowup') return '↑'
    if (low === 'down' || low === 'arrowdown') return '↓'
    if (low === 'left' || low === 'arrowleft') return '←'
    if (low === 'right' || low === 'arrowright') return '→'
    return part.length === 1 ? part.toUpperCase() : part
  })

  return mac ? mapped.join('') : mapped.join('+')
}

/**
 * Builds a clean icon + label + optional count fragment for `[role="tab"]` buttons.
 */
export function createTabLabel(
  icon: IconName,
  label: string,
  count?: string | number
): DocumentFragment {
  const frag = document.createDocumentFragment()
  frag.append(createIcon(icon, 13))
  const textSpan = document.createElement('span')
  textSpan.className = 'tab-label-text'
  textSpan.textContent = label
  frag.append(textSpan)
  if (count !== undefined && count !== '') {
    const countSpan = document.createElement('span')
    countSpan.className = 'tab-count'
    countSpan.textContent = String(count)
    frag.append(countSpan)
  }
  return frag
}
