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
