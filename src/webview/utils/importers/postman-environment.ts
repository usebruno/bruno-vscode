import { BrunoError } from 'utils/common/error';
import { postmanToBrunoEnvironment } from '@usebruno/converters';

const importEnvironment = async (parsedFiles: any) => {
  try {
    const environments = [];

    for (const parsedFile of parsedFiles) {
      try {
        const environment = postmanToBrunoEnvironment(parsedFile.content);
        environments.push(environment);
      } catch (err) {
        console.error(`Error processing file: ${parsedFile.fileName}`, err);
        throw new BrunoError(`Failed to process ${parsedFile.fileName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return environments;
  } catch (err) {
    throw err instanceof BrunoError ? err : new BrunoError('Import Environment failed');
  }
};

export default importEnvironment;
