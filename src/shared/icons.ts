const SVG_NS = 'http://www.w3.org/2000/svg'

export type IconName =
  | 'undo'
  | 'redo'
  | 'close'
  | 'chevronRight'
  | 'chevronDown'
  | 'check'
  | 'statusOk'
  | 'statusErr'
  | 'moreHorizontal'
  | 'sparkle'
  | 'shieldCheck'
  | 'eye'
  | 'eyeOff'
  | 'help'
  | 'refresh'
  | 'plus'
  | 'arrowUp'
  | 'arrowDown'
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
  | 'pin'
  | 'filter'
  | 'radio'
  | 'table'
  | 'command'
  | 'certificate'
  | 'download'
  | 'layers'
  | 'copy'
  | 'code'
  | 'play'
  | 'alertTriangle'
  | 'checkCircle'
  | 'xCircle'
  | 'unlock'
  | 'globe'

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
    paths: [
      'M13 8a5 5 0 1 1-1.4-3.5L13 6',
      'M13 3v3h-3'
    ]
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
