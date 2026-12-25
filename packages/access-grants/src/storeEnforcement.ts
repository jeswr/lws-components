import { permits } from './evaluate.js';
import type { AccessQuery } from './model.js';
import type { ParseOptions } from './parse.js';
import { parseAccess } from './parse.js';
import type { AccessStore, Enforcement } from './service.js';

/**
 * Enforces grants directly from the grant store, without a policy engine.
 *
 * A grant applies once it is stored, and stops as soon as its revocation starts. Every decision reads all grants of
 * the storage, so use a policy engine for storages with thousands of grants.
 */
export class StoreEnforcement implements Enforcement {
  public constructor(private readonly store: AccessStore, private readonly options: ParseOptions = {}) {}

  /** Nothing to do: the record in the store is what is enforced. */
  public readonly apply: Enforcement['apply'] = async(): Promise<void> => {};
  public readonly revoke: Enforcement['revoke'] = async(): Promise<void> => {};

  /** Whether a grant allows the operation. `storage` is the storage that holds the resource. */
  public async isAllowed(storage: string, query: AccessQuery): Promise<boolean> {
    return (await this.areAllowed(storage, [ query ]))[0]!;
  }

  /** Decides about several operations at once, reading the grants only once. */
  public async areAllowed(storage: string, queries: readonly AccessQuery[]): Promise<boolean[]> {
    const permissions = (await this.store.list('AccessGrant', storage))
      .filter(({ state }): boolean => state === 'active')
      .flatMap(({ document }) => parseAccess(document, this.options).permissions);
    return queries.map((query): boolean => permissions.some((permission): boolean => permits(permission, query)));
  }
}
