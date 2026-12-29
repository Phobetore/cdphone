import { createRequire } from 'node:module';

// An "import" of node:http reads all of its exports, and one of them loads the whole "fetch" of Node, which cdphone
// never uses. Each command would take that much longer to start.
export const { createServer, request, STATUS_CODES } = createRequire(import.meta.url)('node:http') as
  typeof import('node:http');
