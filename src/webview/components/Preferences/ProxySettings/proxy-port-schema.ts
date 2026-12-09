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
