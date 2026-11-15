import test from 'node:test';import assert from 'node:assert/strict';import {startupReadError} from './startup-read-error.js';
const legacy='No se pudo confirmar la operación. Si estabas enviando, conserva la revisión y consulta el historial antes de crear otro mensaje.';
test('startup and chat reads never show the uncertain-send warning on infrastructure failures',()=>{for(const op of ['accounts','inbox','messages'])for(const status of [undefined,503]){const message=startupReadError(op,{error:legacy},status);assert.equal(message.includes('enviando'),false);assert.equal(message.includes('Se reintentará automáticamente'),true)}});
test('denial, provider connection errors and all write failures keep their actual instructions',()=>{for(const status of [401,403,502])assert.equal(startupReadError('messages',{error:'Actual error'},status),'Actual error');for(const op of ['send_message','native_activate','like_message'])assert.equal(startupReadError(op,{error:legacy},503),legacy)});
test('HTTP 402 explains a service restriction on access reads without replacing write errors', () => {
 for (const operation of ['accounts', 'inbox', 'messages']) {
  assert.match(startupReadError(operation, {error: legacy}, 402), /restringido por cuota/);
 }
 assert.equal(startupReadError('send_message', {error: legacy}, 402), legacy);
});
