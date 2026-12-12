import type { JsonSchema } from '../app/shared/schema-form/schema';

/** Schemas as the lab API server publishes them (Beskar7 v0.15.1), spec only. */
export const PHYSICALHOST_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    spec: {
      type: 'object',
      required: ['redfishConnection'],
      properties: {
        cleaning: {
          type: 'object',
          properties: {
            mode: {
              type: 'string',
              default: 'Disabled',
              enum: ['Disabled', 'Metadata'],
            },
            request: {
              type: 'string',
              maxLength: 253,
            },
          },
        },
        consumerPool: {
          type: 'string',
          maxLength: 63,
          pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$',
        },
        consumerRef: {
          type: 'object',
          properties: {
            apiVersion: {
              type: 'string',
            },
            fieldPath: {
              type: 'string',
            },
            kind: {
              type: 'string',
            },
            name: {
              type: 'string',
            },
            namespace: {
              type: 'string',
            },
            resourceVersion: {
              type: 'string',
            },
            uid: {
              type: 'string',
            },
          },
          'x-kubernetes-map-type': 'atomic',
        },
        inspection: {
          type: 'object',
          required: ['imageURL'],
          properties: {
            imageURL: {
              type: 'string',
              pattern: '^https?://[^\\s]+$',
            },
            request: {
              type: 'string',
              maxLength: 253,
            },
          },
        },
        inspector: {
          type: 'object',
          properties: {
            console: {
              type: 'array',
              maxItems: 4,
              items: {
                type: 'string',
                maxLength: 32,
                pattern: '^[A-Za-z][A-Za-z0-9]{0,15}(,[0-9]{1,7}([noe][5-8]?r?)?)?$',
              },
              'x-kubernetes-list-type': 'atomic',
            },
          },
        },
        networkDataSecretRef: {
          type: 'string',
          maxLength: 253,
          pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$',
        },
        redfishConnection: {
          type: 'object',
          required: ['address', 'credentialsSecretRef'],
          properties: {
            address: {
              type: 'string',
              pattern: '^(https?://)[a-zA-Z0-9.-]+(:[0-9]+)?(/.*)?$',
            },
            caBundleSecretRef: {
              type: 'string',
            },
            credentialsSecretRef: {
              type: 'string',
              minLength: 1,
            },
            insecureSkipVerify: {
              type: 'boolean',
              default: false,
            },
          },
        },
      },
    },
  },
  'x-kubernetes-group-version-kind': [
    {
      group: 'infrastructure.cluster.x-k8s.io',
      kind: 'PhysicalHost',
      version: 'v1beta2',
    },
  ],
} as JsonSchema;

export const PHYSICALHOSTPOOL_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    spec: {
      type: 'object',
      required: ['hostNamespaces', 'namespaceSelector'],
      properties: {
        hostNamespaces: {
          type: 'array',
          maxItems: 32,
          minItems: 1,
          items: {
            type: 'string',
            maxLength: 63,
            pattern: '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$',
          },
          'x-kubernetes-list-type': 'set',
        },
        namespaceSelector: {
          type: 'object',
          properties: {
            matchExpressions: {
              type: 'array',
              items: {
                type: 'object',
                required: ['key', 'operator'],
                properties: {
                  key: {
                    type: 'string',
                  },
                  operator: {
                    type: 'string',
                  },
                  values: {
                    type: 'array',
                    items: {
                      type: 'string',
                    },
                    'x-kubernetes-list-type': 'atomic',
                  },
                },
              },
              'x-kubernetes-list-type': 'atomic',
            },
            matchLabels: {
              type: 'object',
              additionalProperties: {
                type: 'string',
              },
            },
          },
          'x-kubernetes-map-type': 'atomic',
        },
      },
    },
  },
  'x-kubernetes-group-version-kind': [
    {
      group: 'infrastructure.cluster.x-k8s.io',
      kind: 'PhysicalHostPool',
      version: 'v1beta2',
    },
  ],
} as JsonSchema;
