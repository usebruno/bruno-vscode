import * as Yup from 'yup';

// Formik uses an empty string for a cleared number input. Only omission
// selects the protocol default; explicit zero must fail range validation.
export const proxyPortSchema = Yup.number()
  .min(1)
  .max(65535)
  .integer()
  .typeError('Specify port between 1 and 65535')
  .nullable()
  .transform((value, originalValue) => originalValue === '' || originalValue === null ? null : value);

/** Inactive manual fields cannot prevent saving Off/System mode. */
export const normalizeInactiveProxyPort = <T extends { disabled?: boolean; inherit?: boolean; config?: { port?: unknown } }>(
  values: T, savedPort: unknown
): T => {
  if (!(values?.disabled || values?.inherit) || !values.config || proxyPortSchema.isValidSync(values.config.port)) {
    return values;
  }

  return {
    ...values,
    config: { ...values.config, port: proxyPortSchema.isValidSync(savedPort) ? savedPort : null }
  };
};
