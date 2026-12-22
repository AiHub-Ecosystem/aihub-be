const { validateRequiredComposeVariables } =
  require('./check-required-compose-vars.cjs') as {
    validateRequiredComposeVariables: (
      compose: string,
      envTemplate: string,
    ) => void;
  };

describe('required production Compose variables', () => {
  it('rejects a required variable absent from the existing host env template', () => {
    expect(() =>
      validateRequiredComposeVariables(
        'image: ${AIHUB_NEW_REQUIRED_VALUE:?AIHUB_NEW_REQUIRED_VALUE is required}',
        'AIHUB_EXISTING_VALUE=example\n',
      ),
    ).toThrow(
      'required Compose variables missing from .env.production.example: AIHUB_NEW_REQUIRED_VALUE',
    );
  });

  it('accepts required variables declared in the host env template', () => {
    expect(() =>
      validateRequiredComposeVariables(
        'image: ${AIHUB_EXISTING_VALUE:?AIHUB_EXISTING_VALUE is required}',
        'AIHUB_EXISTING_VALUE=example\n',
      ),
    ).not.toThrow();
  });
});
