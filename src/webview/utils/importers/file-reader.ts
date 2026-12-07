import { BrunoError } from 'utils/common/error';

const readFile = (file: File) => {
  return new Promise<{ fileName: string; content: unknown }>((resolve, reject) => {
    const fileReader = new FileReader();
    fileReader.onload = (e) => {
      try {
        const result = e.target?.result;
        if (typeof result !== 'string') {
          reject(new BrunoError(`Unable to read file: ${file.name}`));
          return;
        }
        const parsed = JSON.parse(result);
        resolve({ fileName: file.name, content: parsed });
      } catch (err) {
        console.error(err);
        reject(new BrunoError(`Unable to parse JSON file: ${file.name}`));
      }
    };
    fileReader.onerror = (err) => reject(err);
    fileReader.readAsText(file);
  });
};

export const readMultipleFiles = async (files: any) => {
  if (!files || files.length === 0) {
    throw new BrunoError('No files selected');
  }

  const parsedFiles = [];

  for (const file of files) {
    if (!file.name.toLowerCase().endsWith('.json')) {
      throw new BrunoError(`Invalid file type: ${file.name}. Only JSON files are supported.`);
    }

    try {
      const parsedFile = await readFile(file);
      parsedFiles.push(parsedFile);
    } catch (err) {
      throw new BrunoError(`Failed to read ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return parsedFiles;
};
