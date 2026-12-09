import { describe, expect, it } from 'vitest';
import { createExternalClients } from '../../src/adapters/index.js';
import { loadConfig } from '../../src/config.js';
import { createFakeFetch, json } from '../helpers/fake-fetch.js';

describe('createExternalClients', () => {
  it('キーが未設定なら、そのクライアントは作らない', () => {
    expect(createExternalClients(loadConfig({}))).toEqual({
      googleMaps: undefined,
      navitime: undefined,
    });
  });

  it('設定のキーでクライアントを作る', async () => {
    const api = createFakeFetch().on(
      'GET',
      'https://navitime-transport.p.rapidapi.com/transport_node/autocomplete',
      () => json({ items: [] }),
    );
    const config = loadConfig({ GOOGLE_MAPS_SERVER_KEY: 'g-key', NAVITIME_RAPIDAPI_KEY: 'n-key' });
    const clients = createExternalClients(config, {
      fetch: api.fetch,
      metrics: { record() {} },
    });
    expect(clients.googleMaps).toBeDefined();
    await clients.navitime?.suggestStations('新宿');
    expect(api.calls[0]?.headers.get('x-rapidapi-key')).toBe('n-key');
  });

  it('MOCK_EXTERNAL=true なら、キーがあってもモックを返し、通信しない', async () => {
    const api = createFakeFetch();
    const config = loadConfig({
      MOCK_EXTERNAL: 'true',
      GOOGLE_MAPS_SERVER_KEY: 'g-key',
      NAVITIME_RAPIDAPI_KEY: 'n-key',
    });
    const clients = createExternalClients(config, { fetch: api.fetch, metrics: { record() {} } });
    expect(await clients.googleMaps?.geocode('東京都世田谷区')).toMatchObject({
      formattedAddress: '東京都世田谷区',
    });
    expect(await clients.navitime?.suggestStations('渋')).toMatchObject([{ stationName: '渋谷' }]);
    const tokyo = { lat: 35.6812, lng: 139.7671 };
    const home = { lat: 35.6437, lng: 139.6703 };
    expect(
      await clients.googleMaps?.computeRoute({ origin: home, destination: tokyo, mode: 'walk' }),
    ).toBeDefined();
    expect(await clients.navitime?.searchTransitRoutes({ start: home, goal: tokyo })).toHaveLength(
      1,
    );
    expect(api.calls).toHaveLength(0);
  });
});
