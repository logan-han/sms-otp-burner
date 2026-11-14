const fs = require('fs');
const path = require('path');
const mime = require('mime-types');
const { getRequestOrigin, getResponseHeaders } = require('./cors');
const { log } = require('./log');

const BUILD_DIR = path.resolve(__dirname, '..', '..', 'build');

// Matches the /static/{js,css,media}/{proxy+} httpApi routes in serverless.yml and Vite's output directories.
const STATIC_DIRS = ['js', 'css', 'media'];

const resolveRequestedPath = (event) => {
  let requestedPath = event.pathParameters?.proxy || 'index.html';
  if (requestedPath === '/') {
    requestedPath = 'index.html';
  }

  const routeKey = event.routeKey || '';
  const staticDir = STATIC_DIRS.find((dir) => routeKey.includes(`/static/${dir}/`));
  if (staticDir) {
    requestedPath = `static/${staticDir}/${event.pathParameters.proxy}`;
  }
  return requestedPath;
};

const isTextContent = (contentType) =>
  contentType.startsWith('text/')
  || contentType.includes('javascript')
  || contentType.includes('json')
  || contentType.includes('css')
  || contentType.includes('html');

const serveFile = (filePath, requestOrigin) => {
  const contentType = mime.lookup(filePath) || 'application/octet-stream';
  const headers = { ...getResponseHeaders(requestOrigin), 'Content-Type': contentType };
  if (isTextContent(contentType)) {
    return {
      statusCode: 200,
      headers,
      body: fs.readFileSync(filePath, 'utf-8'),
      isBase64Encoded: false,
    };
  }
  return {
    statusCode: 200,
    headers,
    body: fs.readFileSync(filePath).toString('base64'),
    isBase64Encoded: true,
  };
};

const htmlResponse = (statusCode, body, requestOrigin) => ({
  statusCode,
  headers: { ...getResponseHeaders(requestOrigin), 'Content-Type': 'text/html' },
  body,
});

const serveSpaFallback = (requestOrigin) => {
  const indexPath = path.resolve(BUILD_DIR, 'index.html');
  if (fs.existsSync(indexPath)) {
    return htmlResponse(200, fs.readFileSync(indexPath, 'utf-8'), requestOrigin);
  }
  return htmlResponse(
    404,
    '<html><body><h1>React App Not Found</h1><p>Please run <code>yarn build:react</code>.</p></body></html>',
    requestOrigin,
  );
};

const forbidden = (requestOrigin) =>
  htmlResponse(403, '<html><body><h1>403 Forbidden</h1><p>Access denied.</p></body></html>', requestOrigin);

const serveFrontend = async (event) => {
  const requestOrigin = getRequestOrigin(event);

  log.info('Frontend request', { path: event.path || event.rawPath });

  const requestedPath = resolveRequestedPath(event);

  // Reject traversal before the path is used, then confirm the resolved path stays under BUILD_DIR.
  if (requestedPath.includes('..') || path.isAbsolute(requestedPath)) {
    log.warn('Path traversal attempt blocked', { requestedPath });
    return forbidden(requestOrigin);
  }

  const filePath = path.resolve(BUILD_DIR, requestedPath);
  if (!filePath.startsWith(`${BUILD_DIR}${path.sep}`)) {
    log.warn('Path traversal attempt blocked', { requestedPath });
    return forbidden(requestOrigin);
  }

  try {
    if (fs.existsSync(filePath)) {
      return serveFile(filePath, requestOrigin);
    }
    if (requestedPath === 'favicon.ico') {
      const faviconSvg = path.resolve(BUILD_DIR, 'favicon.svg');
      if (fs.existsSync(faviconSvg)) {
        return serveFile(faviconSvg, requestOrigin);
      }
    }
    return serveSpaFallback(requestOrigin);
  } catch (error) {
    log.error('Error serving frontend', error);
    return htmlResponse(
      500,
      '<html><body><h1>Error</h1><p>Could not load the application.</p></body></html>',
      requestOrigin,
    );
  }
};

module.exports = { serveFrontend };
