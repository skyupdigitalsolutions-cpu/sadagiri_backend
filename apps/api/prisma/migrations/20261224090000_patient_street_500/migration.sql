-- PatientUpsertRequest.address.street is validated to 500 characters (packages/validation patientSchema).
ALTER TABLE "patients" ALTER COLUMN "address_street" TYPE VARCHAR(500);
