/**
 * Prints enabled services as `name<TAB>packagePath`, one per line.
 *
 * Exists so deploy.sh can read the registry in lib/config.ts instead of keeping
 * its own copy of the list — a second list is a second thing to forget to update.
 */
import { enabledServices } from '../lib/config';

for (const service of enabledServices()) {
  process.stdout.write(`${service.name}\t${service.packagePath}\n`);
}
