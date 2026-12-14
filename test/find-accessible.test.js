import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_FIND_AX_NODES,
  accessibleProperty,
  findAccessibleLocator,
  matchAccessibleNode,
  normalizeAccessibleName,
  normalizeAccessibleRole,
} from '../extension/find-accessible.js'

function axNode(overrides = {}) {
  return {
    ignored: false,
    backendDOMNodeId: 1,
    role: { value: 'button' },
    name: { value: 'Save' },
    properties: [],
    ...overrides,
  }
}

function descriptor(overrides = {}) {
  return {
    tag: 'button',
    role: null,
    ariaLabel: null,
    text: 'Save',
    href: null,
    visible: true,
    inViewport: true,
    enabled: true,
    bounds: { x: 10, y: 20, width: 80, height: 30 },
    center: { x: 50, y: 35 },
    centerHit: true,
    selector: '#save',
    ...overrides,
  }
}

function fakeTransport({ nodes, descriptors = {}, selectorResults = {}, describeResults = {}, resolveFails = new Set() } = {}) {
  const calls = []
  return {
    calls,
    async send(method, params) {
      calls.push({ method, params })
      switch (method) {
        case 'Accessibility.enable': return {}
        case 'Accessibility.disable': return {}
        case 'Accessibility.getFullAXTree': return { nodes }
        case 'DOM.resolveNode': {
          if (resolveFails.has(params.backendNodeId)) throw new Error('resolve failed')
          return { object: { objectId: 'object-' + String(params.backendNodeId) } }
        }
        case 'Runtime.callFunctionOn': return { result: { value: descriptors[params.objectId] ?? descriptor() } }
        case 'Runtime.releaseObject': return {}
        case 'DOM.querySelectorAll': return { nodeIds: selectorResults[params.selector] ?? [7] }
        case 'DOM.describeNode': {
          const backend = describeResults[params.nodeId]
          return { node: backend === undefined ? { backendNodeId: 1 } : { backendNodeId: backend } }
        }
        default: throw new Error('unexpected method ' + method)
      }
    },
  }
}

describe('accessible locator matching', () => {
  it('normalizes role and name input', () => {
    assert.equal(normalizeAccessibleRole('  BUTTON '), 'button')
    assert.equal(normalizeAccessibleRole(null), '')
    assert.equal(normalizeAccessibleName('  Save\n  Draft '), 'save draft')
    assert.equal(normalizeAccessibleName(7), '')
  })

  it('matches role, name substring, and both as AND', () => {
    const node = axNode()
    assert.equal(matchAccessibleNode(node, { role: 'button' }), true)
    assert.equal(matchAccessibleNode(node, { name: 'sav' }), true)
    assert.equal(matchAccessibleNode(node, { role: 'button', name: 'save' }), true)
    assert.equal(matchAccessibleNode(node, { role: 'link' }), false)
    assert.equal(matchAccessibleNode(node, { name: 'cancel' }), false)
    assert.equal(matchAccessibleNode(node, { role: 'button', name: 'cancel' }), false)
  })

  it('drops ignored, unmapped, and nameless/different-role nodes', () => {
    assert.equal(matchAccessibleNode(axNode({ ignored: true }), { role: 'button' }), false)
    assert.equal(matchAccessibleNode(axNode({ backendDOMNodeId: undefined }), {}), false)
    assert.equal(matchAccessibleNode(axNode({ name: { value: '' } }), { name: 'save' }), false)
  })

  it('reads boolean AX properties from boolean or string true', () => {
    const node = axNode({
      properties: [
        { name: 'focusable', value: { value: true } },
        { name: 'editable', value: { value: 'true' } },
      ],
    })
    assert.equal(accessibleProperty(node, 'focusable'), true)
    assert.equal(accessibleProperty(node, 'editable'), true)
    assert.equal(accessibleProperty(node, 'missing'), false)
  })
})

describe('accessible locator results', () => {
  it('returns browser role/name, descriptor fields, and a verified selector', async () => {
    const transport = fakeTransport({ nodes: [axNode()] })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', name: 'Save', limit: 20,
    })
    assert.equal(result.mode, 'locator')
    assert.equal(result.matchCount, 1)
    assert.equal(result.truncated, false)
    assert.equal(result.candidates.length, 1)
    const [candidate] = result.candidates
    assert.equal(candidate.index, 0)
    assert.equal(candidate.computedRole, 'button')
    assert.equal(candidate.accessibleName, 'Save')
    assert.equal(candidate.tag, 'button')
    assert.equal(candidate.text, 'Save')
    assert.equal(candidate.visible, true)
    assert.equal(candidate.centerHit, true)
    assert.equal(candidate.uniqueSelector, '#save')
    assert.equal(candidate.selectorReason, null)
    assert.deepEqual(transport.calls.map(call => call.method), [
      'Accessibility.enable',
      'Accessibility.getFullAXTree',
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
      'Runtime.releaseObject',
      'DOM.querySelectorAll',
      'DOM.describeNode',
      'Accessibility.disable',
    ])
  })

  it('ignores non-element AX roles before mapping or counting', async () => {
    const transport = fakeTransport({
      nodes: [
        axNode({ backendDOMNodeId: 2, role: { value: 'StaticText' }, name: { value: 'Save' } }),
        axNode({ backendDOMNodeId: 3, role: { value: 'RootWebArea' }, name: { value: 'Save page' } }),
        axNode({ backendDOMNodeId: 1, role: { value: 'button' }, name: { value: 'Save' } }),
      ],
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, name: 'Save', limit: 20,
    })
    assert.equal(result.matchCount, 1)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].tag, 'button')
    assert.deepEqual(
      transport.calls.filter(call => call.method === 'DOM.resolveNode').map(call => call.params.backendNodeId),
      [1],
    )
  })

  it('skips invisible elements and applies limit after mapping', async () => {
    const transport = fakeTransport({
      nodes: [
        axNode({ backendDOMNodeId: 1, name: { value: 'Save hidden duplicate' } }),
        axNode({ backendDOMNodeId: 2, name: { value: 'Save visible' } }),
      ],
      descriptors: {
        'object-1': descriptor({ visible: false, selector: null, text: 'Save hidden duplicate' }),
        'object-2': descriptor({ visible: true, selector: null, text: 'Save visible' }),
      },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, name: 'Save', limit: 1,
    })
    assert.equal(result.matchCount, 1)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].visible, true)
    assert.equal(result.candidates[0].text, 'Save visible')
    assert.equal(result.truncated, false)
  })

  it('prefers the page descriptor editable flag over an absent AX property', async () => {
    const transport = fakeTransport({
      nodes: [axNode()],
      descriptors: { 'object-1': descriptor({ editable: true, selector: null }) },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.equal(result.candidates[0].editable, true)
  })

  it('returns null selector and a reason when the selector is not verified', async () => {
    const transport = fakeTransport({
      nodes: [axNode()],
      selectorResults: { '#save': [7, 8] },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.equal(result.candidates[0].uniqueSelector, null)
    assert.equal(result.candidates[0].selectorReason, 'not-unique-or-unverified')
  })

  it('returns null selector and a reason when the selector resolves to a different node', async () => {
    const transport = fakeTransport({
      nodes: [axNode()],
      describeResults: { 7: 99 },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.equal(result.candidates[0].uniqueSelector, null)
    assert.equal(result.candidates[0].selectorReason, 'not-unique-or-unverified')
  })

  it('reports page truncation without losing matchCount', async () => {
    const transport = fakeTransport({
      nodes: [axNode({ backendDOMNodeId: 1 }), axNode({ backendDOMNodeId: 2, name: { value: 'Save draft' } })],
      descriptors: {
        'object-1': descriptor({ selector: null }),
        'object-2': descriptor({ selector: null, text: 'Save draft' }),
      },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 1,
    })
    assert.equal(result.matchCount, 2)
    assert.equal(result.truncated, true)
    assert.equal(result.truncatedBy, 'page')
    assert.equal(result.hasMore, true)
    assert.equal(result.nextPage, 2)
    assert.equal(result.candidates.length, 1)
  })

  it('reports hasMore when the AX-match cap hides later pages', async () => {
    const nodes = Array.from({ length: 201 }, (_, index) => axNode({
      backendDOMNodeId: index + 1,
      name: { value: 'Save ' + String(index) },
    }))
    const transport = fakeTransport({ nodes })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.equal(result.matchCount, 200)
    assert.equal(result.candidates.length, 20)
    assert.equal(result.hasMore, true)
    assert.equal(result.nextPage, 2)
    assert.equal(result.truncatedBy, 'ax-matches')
  })

  it('reports hasMore for a full page after a mapping failure', async () => {
    const transport = fakeTransport({
      nodes: [
        axNode({ backendDOMNodeId: 1 }),
        axNode({ backendDOMNodeId: 2, name: { value: 'Save two' } }),
      ],
      resolveFails: new Set([2]),
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 1,
    })
    assert.equal(result.matchCount, 1)
    assert.equal(result.hasMore, true)
    assert.equal(result.nextPage, 2)
    assert.equal(result.truncatedBy, 'mapping')
  })

  it('returns another page with global indexes', async () => {
    const transport = fakeTransport({
      nodes: [
        axNode({ backendDOMNodeId: 1, name: { value: 'Save one' } }),
        axNode({ backendDOMNodeId: 2, name: { value: 'Save two' } }),
        axNode({ backendDOMNodeId: 3, name: { value: 'Save three' } }),
      ],
      descriptors: {
        'object-1': descriptor({ selector: null, text: 'Save one' }),
        'object-2': descriptor({ selector: null, text: 'Save two' }),
        'object-3': descriptor({ selector: null, text: 'Save three' }),
      },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 2, page: 2,
    })
    assert.equal(result.page, 2)
    assert.equal(result.pageSize, 2)
    assert.equal(result.matchCount, 3)
    assert.equal(result.hasMore, false)
    assert.equal(result.nextPage, null)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].index, 2)
    assert.equal(result.candidates[0].text, 'Save three')
  })

  it('filters by keyword over text and accessible name', async () => {
    const transport = fakeTransport({
      nodes: [
        axNode({ backendDOMNodeId: 1, name: { value: 'Save' } }),
        axNode({ backendDOMNodeId: 2, name: { value: 'Save draft' } }),
      ],
      descriptors: {
        'object-1': descriptor({ selector: null, text: 'Save' }),
        'object-2': descriptor({ selector: null, text: 'Draft article' }),
      },
    })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', keyword: 'draft', limit: 20,
    })
    assert.equal(result.matchCount, 1)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].accessibleName, 'Save draft')
  })

  it('marks mapping failures as truncated and skips the candidate', async () => {
    const transport = fakeTransport({ nodes: [axNode()], resolveFails: new Set([1]) })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.deepEqual(result.candidates, [])
    assert.equal(result.truncated, true)
    assert.equal(result.truncatedBy, 'mapping')
  })

  it('caps AX node scanning explicitly', async () => {
    const nodes = Array.from({ length: MAX_FIND_AX_NODES + 1 }, (_, index) => axNode({
      backendDOMNodeId: index + 1,
      role: { value: 'generic' },
      name: { value: '' },
    }))
    const transport = fakeTransport({ nodes })
    const result = await findAccessibleLocator({
      send: transport.send, rootNodeId: 1, role: 'button', limit: 20,
    })
    assert.equal(result.truncated, true)
    assert.equal(result.truncatedBy, 'ax-nodes')
    assert.equal(result.candidates.length, 0)
  })
})
