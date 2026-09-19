/**
 * Prints every deploy target as `kind<TAB>name<TAB>repo<TAB>stackId`, one per line.
 * `kind` is `backend` or `frontend`; frontends have no stack, so stackId is `-`.
 *
 * Exists so deploy.sh can read the registry in lib/config.ts instead of keeping
 * its own copy of the list — a second list is a second thing to forget to update.
 */
import { FRONTENDS, enabledServices, stackIdFor } from '../lib/config';

for (const service of enabledServices()) {
  process.stdout.write(`backend\t${service.name}\t${service.repo}\t${stackIdFor(service.name)}\n`);
}
for (const frontend of FRONTENDS) {
  process.stdout.write(`frontend\t${frontend.name}\t${frontend.repo}\t-\n`);
}
