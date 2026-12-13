import type { AxiosInstance } from 'axios';
import { aws4Interceptor } from 'aws4-axios';
import { lookupAwsProfile } from './aws-credential-process';

export interface AwsV4Config {
  profileName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  region?: string;
  service?: string;
}

export interface RequestWithAwsConfig {
  awsv4config?: AwsV4Config;
}

function isStrPresent(str: string | undefined | null): boolean {
  return Boolean(str && str !== '' && str !== 'undefined');
}

// SDK profile resolution can outlive a caller's preparation deadline. Keep
// ownership until actual settlement; do not cache resolved credentials.
type ProfileCredentials = Awaited<ReturnType<typeof lookupAwsProfile>>;
const MAX_PENDING_PROFILE_LOOKUPS = 8;
const pendingProfiles = new Map<string, Promise<ProfileCredentials>>();

const lookupProfile = (profile: string): Promise<ProfileCredentials> => {
  const pending = pendingProfiles.get(profile);
  if (pending) {
    return pending;
  }
  if (pendingProfiles.size >= MAX_PENDING_PROFILE_LOOKUPS) {
    return Promise.reject(Object.assign(new Error('AWS profile resolution is busy; retry the request'), { code: 'EBUSY' }));
  }
  // Callers can fail before the OS finishes cleanup. Keep sharing that
  // result until close so retries cannot start another worker in its place.
  const operation = new Promise<ProfileCredentials>((resolve, reject) => {
    const lookup = lookupAwsProfile({ profile, ignoreCache: true }, () =>
      reject(Object.assign(new Error('AWS profile lookup timed out'), { code: 'ETIMEDOUT' }))
    );
    const release = () => pendingProfiles.delete(profile);
    void lookup.then(release, release);
    void lookup.then(resolve, reject);
  });
  pendingProfiles.set(profile, operation);

  return operation;
};

async function resolveAwsV4Credentials(request: RequestWithAwsConfig): Promise<AwsV4Config> {
  const awsv4 = request.awsv4config ? { ...request.awsv4config } : undefined;
  if (!awsv4) {
    return {};
  }

  if (isStrPresent(awsv4.profileName)) {
    try {
      const credentials = await lookupProfile(awsv4.profileName);
      awsv4.accessKeyId = credentials.accessKeyId;
      awsv4.secretAccessKey = credentials.secretAccessKey;
      awsv4.sessionToken = credentials.sessionToken;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EBUSY' || code === 'ETIMEDOUT' || code === 'EAWSPROFILE') {
        throw error;
      }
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
      region: awsv4.region,
      service: awsv4.service
    },
    credentials: {
      accessKeyId: awsv4.accessKeyId,
      secretAccessKey: awsv4.secretAccessKey,
      sessionToken: awsv4.sessionToken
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
