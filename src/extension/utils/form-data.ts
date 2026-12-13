import path from 'path';
export { createFormData, measureMultipartFiles, releaseFormData } from '../ipc/network/multipart-files';

export interface MultipartField {
  name: string;
  type?: 'text' | 'file' | string;
  value: string | string[] | Buffer;
  contentType?: string;
}

export const formatMultipartData = (multipartData: MultipartField[], boundary: string): string => {
  if (!Array.isArray(multipartData) || multipartData.length === 0) {
    return '';
  }

  const normalizeBoundary = (b: string): string => {
    const value = b || 'boundary';
    return value.replace(/^--+/, '').replace(/--+$/, '');
  };

  const getFileName = (filePath: string | Buffer): string => {
    if (Buffer.isBuffer(filePath)) {
      return 'buffer';
    }
    if (typeof filePath === 'string' && filePath.trim()) {
      return path.basename(filePath) || 'file';
    }
    return 'file';
  };

  const formatValue = (value: string | string[] | Buffer): string => {
    if (Buffer.isBuffer(value)) {
      return '[Binary Data]';
    }
    if (Array.isArray(value)) {
      return value.map((v) => String(v ?? '')).join(', ');
    }
    return String(value ?? '');
  };

  const boundaryValue = normalizeBoundary(boundary);
  const parts: string[] = [];

  multipartData.forEach((field) => {
    if (!field || !field.name) return;

    parts.push(`----${boundaryValue}`);
    parts.push('Content-Disposition: form-data');

    if (field.type === 'file') {
      if (Buffer.isBuffer(field.value)) {
        parts.push(`----${boundaryValue}`);
        parts.push('Content-Disposition: form-data');
        parts.push(`name: ${field.name}`);
        parts.push(`value: [File: buffer]`);
        parts.push('');
      } else {
        const filePaths = Array.isArray(field.value) ? field.value : (field.value ? [field.value] : ['']);
        filePaths.forEach((filePath) => {
          parts.push(`----${boundaryValue}`);
          parts.push('Content-Disposition: form-data');
          const fileName = getFileName(filePath);
          parts.push(`name: ${field.name}`);
          parts.push(`value: [File: ${fileName}]`);
          parts.push('');
        });
      }
    } else {
      const value = formatValue(field.value);
      parts.push(`name: ${field.name}`);
      parts.push(`value: ${value}`);
      parts.push('');
    }
  });

  parts.push(`----${boundaryValue}--`);
  return parts.join('\n');
};

