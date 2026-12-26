// tsc leaves the files whose source is gone, and they would be published with the others.
import { rmSync } from 'node:fs';
import { join } from 'node:path';

rmSync(join(import.meta.dirname, '..', 'dist'), { recursive: true, force: true, maxRetries: 10 });
