import type { AxiosInstance } from 'axios';
import { fromIni } from '@aws-sdk/credential-providers';
import { aws4Interceptor } from 'aws4-axios';

export interface AwsV4Config {
  profileName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string | undefined;
  region?: string;
  service?: string;
}

export interface RequestWithAwsConfig {
  awsv4config?: AwsV4Config;
}

function isStrPresent(str: string | undefined | null): str is string {
  return Boolean(str && str !== '' && str !== 'undefined');
}

async function resolveAwsV4Credentials(request: RequestWithAwsConfig): Promise<AwsV4Config> {
  const awsv4 = request.awsv4config;
  if (!awsv4) {
    return {};
  }

  if (isStrPresent(awsv4.profileName)) {
    try {
      const credentialsProvider = fromIni({
        profile: awsv4.profileName,
        ignoreCache: true
      });
      const credentials = await credentialsProvider();
      awsv4.accessKeyId = credentials.accessKeyId;
      awsv4.secretAccessKey = credentials.secretAccessKey;
      awsv4.sessionToken = credentials.sessionToken;
    } catch {
      console.error('Failed to fetch credentials from AWS profile.');
    }
  }

  return awsv4;
}

function addAwsV4Interceptor(axiosInstance: AxiosInstance, request: RequestWithAwsConfig): void {
  if (!request.awsv4config) {
    console.warn('No Auth Config found!');
    return;
  }

  const awsv4 = request.awsv4config;
  if (!isStrPresent(awsv4.accessKeyId) || !isStrPresent(awsv4.secretAccessKey)) {
    console.warn('Required Auth Fields are not present');
    return;
  }

  const interceptor = aws4Interceptor({
    options: {
      ...(awsv4.region !== undefined && { region: awsv4.region }),
      ...(awsv4.service !== undefined && { service: awsv4.service })
    },
    credentials: {
      accessKeyId: awsv4.accessKeyId,
      secretAccessKey: awsv4.secretAccessKey,
      ...(awsv4.sessionToken !== undefined && { sessionToken: awsv4.sessionToken })
    }
  });

  axiosInstance.interceptors.request.use((config) => {
    if ((config as { __skipAwsV4Sign?: boolean }).__skipAwsV4Sign) {
      return config;
    }
    return interceptor(config);
  });
}

export { addAwsV4Interceptor, resolveAwsV4Credentials };
