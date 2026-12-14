import { describe, it, expect } from 'vitest';
import jsyaml from 'js-yaml';
import { exportApiSpec } from './openapi-spec';

const exportItem = (name: string, body: Record<string, unknown>) => {
  const { content } = exportApiSpec({
    name: 'Collection',
    variables: {},
    items: [
      {
        type: 'http-request',
        name,
        depth: 1,
        request: { method: 'POST', url: `https://example.com/${name}`, body }
      }
    ]
  });

  return jsyaml.load(content) as {
    paths: Record<string, Record<string, { requestBody?: unknown }>>;
    components: { schemas: Record<string, unknown>; requestBodies: Record<string, unknown> };
  };
};

describe('exportApiSpec request bodies', () => {
  it('exports a multipart body', () => {
    const spec = exportItem('upload', {
      mode: 'multipartForm',
      multipartForm: [{ name: 'file', value: 'a.txt' }]
    });

    expect(spec.paths['/upload']?.post?.requestBody).toEqual({ $ref: '#/components/requestBodies/upload' });
    expect(spec.components.requestBodies.upload).toBeDefined();
    expect(spec.components.schemas.upload).toBeDefined();
  });

  it('exports a form-urlencoded body', () => {
    const spec = exportItem('login', {
      mode: 'formUrlEncoded',
      formUrlEncoded: [{ name: 'user', value: 'bruno' }]
    });

    expect(spec.paths['/login']?.post?.requestBody).toEqual({ $ref: '#/components/requestBodies/login' });
    expect(spec.components.requestBodies.login).toBeDefined();
    expect(spec.components.schemas.login).toBeDefined();
  });

  it('exports a text body as text/plain', () => {
    const spec = exportItem('note', { mode: 'text', text: 'hello' });

    expect(spec.paths['/note']?.post?.requestBody).toEqual({ content: { 'text/plain': { schema: { type: 'string' } } } });
  });
});
