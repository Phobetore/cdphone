export const meta = { name: 'broken', description: 'Always throws.', params: {} };

export default async function run() {
  throw new Error('no such scene');
}
