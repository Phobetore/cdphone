export const meta = { name: 'echo', description: 'Returns its input.', params: { text: { type: 'string', required: true } } };
export default async function run(params) { return { result: { text: params.text } }; }
