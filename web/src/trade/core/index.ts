/** The exchanges the order core runs, as `venues/index.ts` loads them: its module once, however many there are. */
import url from '../../wasm/order/order.wasm?url';
import type { VenueModule } from '../venues/index';
import { BYBIT } from './bybit';
import { CoreConn, CoreHub, type Exchange } from './hub';
import { compiled } from './module';

let module: Promise<WebAssembly.Module> | undefined;
const load = () => (module ??= compiled(url).catch((e) => ((module = undefined), Promise.reject(e))));

const on = (own: Exchange): VenueModule => ({ hub: (network, env) => new CoreHub(own, network, env, load), conn: (ref, hub) => new CoreConn(ref, hub as CoreHub) });

export const ON_CORE = { bybit: on(BYBIT) };
