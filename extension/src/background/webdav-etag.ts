import { SaxesParser } from 'saxes'

interface DavProperty { status?: string; etag?: string }
interface DavResource { href?: string; properties: DavProperty[] }

function matchesResource(href: string | undefined, target: URL) {
  if (!href) return false
  try {
    const resource = new URL(href, target)
    return resource.origin === target.origin && !resource.search && !resource.hash
      && decodeURI(resource.pathname) === decodeURI(target.pathname)
  } catch {
    return false
  }
}

// A targeted PROPFIND may still return several resources or a failed propstat.
// Only a successful DAV:getetag for the requested file is a validator.
export function propfindTag(xml: string, target: URL) {
  const parser = new SaxesParser({ xmlns: true })
  const elements: string[] = []
  const tags = new Set<string>()
  let resource: DavResource | undefined
  let property: DavProperty | undefined
  let content = ''
  parser.on('doctype', () => { throw new Error('Unexpected WebDAV document type') })
  parser.on('opentag', tag => {
    elements.push(tag.uri === 'DAV:' ? tag.local : '')
    switch (elements.join('/')) {
      case 'multistatus/response': resource = { properties: [] }; break
      case 'multistatus/response/propstat': property = {}; break
    }
    content = ''
  })
  parser.on('text', text => { content += text })
  parser.on('cdata', text => { content += text })
  parser.on('closetag', () => {
    switch (elements.join('/')) {
      case 'multistatus/response/href':
        if (resource) resource.href = content.trim()
        break
      case 'multistatus/response/propstat/status':
        if (property) property.status = content.trim()
        break
      case 'multistatus/response/propstat/prop/getetag':
        if (property) property.etag = content.trim()
        break
      case 'multistatus/response/propstat':
        if (property) resource?.properties.push(property)
        property = undefined
        break
      case 'multistatus/response':
        if (matchesResource(resource?.href, target)) {
          for (const { etag, status } of resource?.properties ?? []) {
            if (etag && /^HTTP\/\S+\s+2\d\d(?:\s|$)/.test(status ?? '')) tags.add(etag)
          }
        }
        resource = undefined
        break
    }
    elements.pop()
    content = ''
  })
  try {
    parser.write(xml).close()
  } catch {
    return undefined
  }
  return tags.size === 1 ? tags.values().next().value : undefined
}
