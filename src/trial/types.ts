export interface ParamSpec {
  type: 'string' | 'number' | 'boolean' | 'object';
  required?: boolean;
  default?: unknown;
}

export interface TrialMeta {
  name: string;
  description: string;
  params: Record<string, ParamSpec>;
}

export interface TrialResult {
  result: unknown;
  /** PNG files in base64, by name. */
  images?: Record<string, string>;
}

export interface LoadedTrial {
  meta: TrialMeta;
  source: string;
  /** SHA-256 of the file, in hexadecimal. */
  hash: string;
  file: string;
}
