import { assertEquals } from 'jsr:@std/assert';
import { consentUrl, readBack } from './bybit-oauth.ts';

Deno.test("Bybit's consent page carries the client, this site's way back and the state", () => {
  const u = new URL(consentUrl({ authorize: 'https://www.bybit.com/en/oauth', client_id: 'abc', back: '/bybit-oauth.html' }, 'https://tradoorterminal.com', 's1'));
  assertEquals(u.origin + u.pathname, 'https://www.bybit.com/en/oauth');
  assertEquals(Object.fromEntries(u.searchParams), { client_id: 'abc', response_type: 'code', redirect_uri: 'https://tradoorterminal.com/bybit-oauth.html', scope: 'openapi', state: 's1' });
});

Deno.test("Bybit's answer is read from the callback's query", () => {
  assertEquals(readBack('?response_type=code&code=sSn87036PCFub1g0FGigexSjT&scope=openapi&state=1234abc'), { code: 'sSn87036PCFub1g0FGigexSjT', state: '1234abc' });
  assertEquals(readBack('?error=access_denied&state=x'), { error: 'access_denied', state: 'x' });
  assertEquals(readBack(''), null);
});
