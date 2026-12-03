import { ASANA_WORKSPACE_IMPORT_SLUG } from './constants';
import initialDomainMapping from './initial_domain_mapping.json';

export function getInitialDomainMapping(importSlug: string) {
  if (importSlug !== ASANA_WORKSPACE_IMPORT_SLUG) return initialDomainMapping;

  // SDK 2.3.0 defaults to the first manifest import when installing mappings.
  return {
    ...initialDomainMapping,
    additional_mappings: { ...initialDomainMapping.additional_mappings, import_slug: ASANA_WORKSPACE_IMPORT_SLUG },
  };
}
