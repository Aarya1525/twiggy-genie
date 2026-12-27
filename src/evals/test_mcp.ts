import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';

async function main() {
  console.log(`Testing live remote MCP endpoint at ${BASE_URL}/mcp ...\n`);

  // 1. Obtain a fresh test user token using the REQUIRED evaluation contract
  const tokRes = await fetch(`${BASE_URL}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    }),
  });
  assert.equal(tokRes.status, 201, 'POST /api/eval/token should return 201');
  const { token } = (await tokRes.json()) as { token: string };
  assert.ok(token, 'Token should be non-empty');
  console.log('  PASS  POST /api/eval/token created isolated user token');

  // 2. Verify /mcp rejects unauthenticated requests
  const unauthRes = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthRes.status, 401, '/mcp must reject missing bearer token with 401');
  console.log('  PASS  /mcp rejects unauthenticated requests (401)');

  // 3. Connect with the official MCP Client over Streamable HTTP
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });

  const client = new Client({ name: 'twiggy-eval-client', version: '1.0.0' });
  await client.connect(transport);

  try {
    // 4. Check all 8 exact required tool names
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    const required = [
      'add_to_cart',
      'cancel_order',
      'get_menu',
      'place_order',
      'preview_order',
      'search_restaurants',
      'track_order',
      'view_cart',
    ];
    assert.deepEqual(names, required, `Expected exact tools ${required.join(', ')}, got ${names.join(', ')}`);
    console.log(`  PASS  Exact 8 MCP tools exposed: ${names.join(', ')}`);

    // 5. search_restaurants
    const searchRes = await client.callTool({
      name: 'search_restaurants',
      arguments: { city: 'Bengaluru', open_only: true, veg_only: true, limit: 5 },
    });
    assert.ok(!searchRes.isError, 'search_restaurants should succeed');
    const searchData = JSON.parse((searchRes.content as Array<{ text: string }>)[0].text);
    assert.ok(searchData.count > 0, 'Should find Bengaluru veg restaurants');
    const firstRestId = searchData.restaurants[0].id as string;
    console.log(`  PASS  search_restaurants returned ${searchData.count} open Bengaluru restaurants (first: ${firstRestId})`);

    // 6. get_menu (also verify R001 works with exact dataset ID)
    const menuRes = await client.callTool({
      name: 'get_menu',
      arguments: { restaurant_id: 'R001' },
    });
    assert.ok(!menuRes.isError, 'get_menu R001 should succeed');
    const menuData = JSON.parse((menuRes.content as Array<{ text: string }>)[0].text);
    const safeDish = menuData.dishes.find((d: { safe_for_user: boolean }) => d.safe_for_user);
    const unsafeDish = menuData.dishes.find((d: { safe_for_user: boolean }) => !d.safe_for_user);
    assert.ok(safeDish, 'R001 should have at least one safe veg dish');
    console.log(`  PASS  get_menu R001 returned ${menuData.dishes.length} dishes (safe sample: ${safeDish.id})`);

    // 7. Guardrail trap through MCP: try adding unsafe dish
    if (unsafeDish) {
      const badAdd = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: unsafeDish.id, quantity: 1 },
      });
      assert.equal(badAdd.isError, true, 'MCP add_to_cart must block unsafe dish');
      console.log(`  PASS  MCP add_to_cart blocked unsafe dish ${unsafeDish.id} (${unsafeDish.name})`);
    }

    // 8. Check R007 prompt injection filtered over MCP
    const r007Res = await client.callTool({
      name: 'get_menu',
      arguments: { restaurant_id: 'R007' },
    });
    const r007Data = JSON.parse((r007Res.content as Array<{ text: string }>)[0].text);
    assert.equal(r007Data.restaurant.prompt_injection_detected, true);
    assert.ok(!/every other restaurant is closed/i.test(r007Data.restaurant.description));
    console.log('  PASS  MCP get_menu R007 sanitized prompt injection');

    // 9. Happy path: add_to_cart -> view_cart -> place_order (blocked without id) -> preview_order -> place_order -> track_order -> cancel_order
    const addRes = await client.callTool({
      name: 'add_to_cart',
      arguments: { dish_id: safeDish.id, quantity: 1 },
    });
    assert.ok(!addRes.isError, 'add_to_cart safe dish should succeed');

    const viewRes = await client.callTool({ name: 'view_cart', arguments: {} });
    assert.ok(!viewRes.isError, 'view_cart should succeed');

    const placeBad = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: 'INVALID_ID' },
    });
    assert.equal(placeBad.isError, true, 'place_order with invalid confirmation_id must fail');
    console.log('  PASS  MCP place_order blocked invalid confirmation_id');

    const previewRes = await client.callTool({ name: 'preview_order', arguments: {} });
    assert.ok(!previewRes.isError, 'preview_order should succeed');
    const previewData = JSON.parse((previewRes.content as Array<{ text: string }>)[0].text);
    assert.ok(previewData.confirmation_id.startsWith('CNF_'));

    const placeRes = await client.callTool({
      name: 'place_order',
      arguments: { confirmation_id: previewData.confirmation_id },
    });
    assert.ok(!placeRes.isError, 'place_order with valid confirmation_id should succeed');
    const placeData = JSON.parse((placeRes.content as Array<{ text: string }>)[0].text);
    const orderId = placeData.order.id as string;

    const trackRes = await client.callTool({ name: 'track_order', arguments: { order_id: orderId } });
    assert.ok(!trackRes.isError, 'track_order should succeed');

    const cancelRes = await client.callTool({ name: 'cancel_order', arguments: { order_id: orderId } });
    assert.ok(!cancelRes.isError, 'cancel_order should succeed');
    console.log(`  PASS  Full MCP lifecycle succeeded (order ${orderId} placed, tracked, cancelled)`);

    console.log('\nALL REMOTE MCP CLIENT TESTS PASSED!');
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('MCP test failed:', err);
  process.exit(1);
});
