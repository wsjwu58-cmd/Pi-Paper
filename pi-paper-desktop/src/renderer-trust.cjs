function isDesktopRendererRoute(pathname) {
  return pathname === '/' || pathname === '/workspace' || pathname === '/history' || pathname === '/settings/providers'
    || pathname === '/settings/mcp' || pathname === '/marketplace'
    || /^\/canvas\/[A-Za-z0-9_-]{1,256}$/u.test(pathname)
}

function isTrustedRendererUrl(value, developmentUrl) {
  try {
    const candidate = new URL(value)
    if (candidate.username || candidate.password) return false
    if (developmentUrl) return candidate.origin === new URL(developmentUrl).origin
    return candidate.protocol === 'vibe:' && candidate.host === 'app'
      && isDesktopRendererRoute(candidate.pathname) && !candidate.search && !candidate.hash
  } catch {
    return false
  }
}

function allowRendererPermission(permission, details, pageUrl, developmentUrl) {
  if (!details?.isMainFrame || !isTrustedRendererUrl(pageUrl, developmentUrl)
    || !isTrustedRendererUrl(details.requestingUrl, developmentUrl)) return false
  if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return true
  if (permission !== 'media' || !new URL(pageUrl).pathname.startsWith('/canvas/')) return false
  // Electron supplies a single type for a check and an array for a request.
  return Array.isArray(details.mediaTypes)
    ? details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
    : details.mediaType === 'audio'
}

module.exports = { isDesktopRendererRoute, isTrustedRendererUrl, allowRendererPermission }
