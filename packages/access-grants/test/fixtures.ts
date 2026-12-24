export const grantDocument = (permission: object = {}, document: object = {}): Record<string, unknown> => ({
  '@context': [ 'https://www.w3.org/ns/lws/v1', 'https://www.w3.org/ns/lws/odrl/v1' ],
  type: [ 'AccessGrant' ],
  storage: 'https://storage.example/',
  access: [{
    type: [ 'Agreement' ],
    profile: 'https://www.w3.org/TR/lws10-odrl-profile/',
    permission: [{
      action: [ 'read' ],
      assigner: 'https://id.example/owner',
      assignee: 'https://id.example/agent',
      target: 'https://storage.example/root/notes/1',
      ...permission,
    }],
  }],
  ...document,
});
