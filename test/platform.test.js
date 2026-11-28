'use strict';

// Runs the plugin against Homebridge's own API object and real HomeKit
// characteristics, with a simulated Shelly on the other side.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { ShellyPulsePlatform, readDevice, MAX_SECONDS } = require('../lib/platform');
const { startMockShelly } = require('./mock-shelly');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Homebridge does not export this class, so it is loaded by file path.
const apiModule = import(
  pathToFileURL(path.join(__dirname, '..', 'node_modules', 'homebridge', 'dist', 'api.js')).href
);

async function boot(t, devices, restored = [], { retrySeconds } = {}) {
  const { HomebridgeAPI } = await apiModule;
  const api = new HomebridgeAPI();
  const lines = [];
  const log = {};
  for (const level of ['debug', 'info', 'success', 'warn', 'error']) {
    log[level] = (message) => lines.push(`${level}: ${message}`);
  }
  const registered = [];
  const unregistered = [];
  api.on('registerPlatformAccessories', (accessories) => registered.push(...accessories));
  api.on('unregisterPlatformAccessories', (accessories) => unregistered.push(...accessories));

  const platform = new ShellyPulsePlatform(log, { platform: 'ShellyPulse', devices }, api);
  if (retrySeconds !== undefined) {
    platform.retrySeconds = retrySeconds;
  }
  restored.forEach((accessory) => platform.configureAccessory(accessory));
  api.signalFinished();
  t.after(() => api.signalShutdown());

  const { Service, Characteristic, HAPStatus } = api.hap;
  return {
    api,
    lines,
    registered,
    unregistered,
    Characteristic,
    failure: HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    switchOf: (accessory) => accessory.getService(Service.Switch).getCharacteristic(Characteristic.On),
    doorOf: (accessory) => {
      const service = accessory.getService(Service.GarageDoorOpener);
      return {
        current: service.getCharacteristic(Characteristic.CurrentDoorState),
        target: service.getCharacteristic(Characteristic.TargetDoorState),
      };
    },
  };
}

test('switch: turning it on in Home pulses the relay and the tile goes back to off', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ name: 'Garage', host: mock.host, pulseSeconds: 0.3, pollSeconds: 0 }]);
  const on = home.switchOf(home.registered[0]);

  await on.handleSetRequest(true);

  assert.deepEqual(mock.lastSet, { on: true, toggleAfter: 0.3 });
  assert.equal(mock.output, true);
  assert.equal(await on.handleGetRequest(), true);

  await sleep(450);

  assert.equal(on.value, false);
  assert.equal(await on.handleGetRequest(), false);
  assert.equal(mock.output, false);
  assert.deepEqual(mock.lastSet, { on: false, toggleAfter: null }, 'the plugin confirms the off itself');
});

test('switch: turning it off during the pulse ends it at once', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ host: mock.host, pulseSeconds: 0.4, pollSeconds: 0 }]);
  const on = home.switchOf(home.registered[0]);

  await on.handleSetRequest(true);
  await on.handleSetRequest(false);
  assert.equal(mock.output, false);

  const requestsAfterOff = mock.requests.length;
  await sleep(550);
  assert.equal(mock.requests.length, requestsAfterOff, 'no late off is sent');
  assert.equal(on.value, false);
});

test('switch: with pulseSeconds 0 it stays on', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ host: mock.host, pulseSeconds: 0, pollSeconds: 0 }]);
  const on = home.switchOf(home.registered[0]);

  await on.handleSetRequest(true);
  await sleep(300);

  assert.deepEqual(mock.lastSet, { on: true, toggleAfter: null });
  assert.equal(mock.output, true);
  assert.equal(on.value, true);
});

test('switch: a command the Shelly refuses is reported to Home as a failure', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ name: 'Garage', host: mock.host, pollSeconds: 0 }]);
  const on = home.switchOf(home.registered[0]);
  await sleep(50); // let the plugin identify the device first
  mock.failNext = 1;

  await assert.rejects(on.handleSetRequest(true), (status) => status === home.failure);

  assert.equal(mock.output, false);
  assert.equal(await on.handleGetRequest(), false);
  assert.ok(home.lines.some((line) => /^error: Garage: could not switch on: .*simulated failure/.test(line)));
});

test('switch: switched on outside Home, it shows on and is turned off after the pulse time', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ host: mock.host, pulseSeconds: 0.3, pollSeconds: 1 }]);
  const on = home.switchOf(home.registered[0]);
  await sleep(100);
  assert.equal(on.value, false);

  mock.output = true; // someone pressed the wall button

  await sleep(1100);
  assert.equal(on.value, true);
  await sleep(450);
  assert.equal(on.value, false);
  assert.equal(mock.output, false);
});

test('switch: a status answer that was already on its way does not undo a command', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  mock.statusDelayMs = 200;
  const home = await boot(t, [{ host: mock.host, pulseSeconds: 5, pollSeconds: 60 }]);
  const on = home.switchOf(home.registered[0]);
  await sleep(60); // the first status check is now waiting for its answer ("off")

  await on.handleSetRequest(true);
  await sleep(300); // the stale "off" has arrived

  assert.equal(on.value, true);
  assert.equal(mock.output, true);
});

test('switch: Home shows No Response once the Shelly stops answering, and recovers', async (t) => {
  const mock = await startMockShelly();
  const home = await boot(t, [{ name: 'Garage', host: mock.host, pollSeconds: 1 }]);
  const on = home.switchOf(home.registered[0]);
  await sleep(100);
  assert.equal(await on.handleGetRequest(), false);
  const port = Number(mock.host.split(':')[1]);

  await mock.close();
  await sleep(3200);
  await assert.rejects(on.handleGetRequest(), (status) => status === home.failure);
  assert.ok(home.lines.some((line) => /^warn: Garage: not reachable: cannot reach/.test(line)));

  const back = await startMockShelly({ port });
  t.after(() => back.close());
  await sleep(1200);
  assert.equal(await on.handleGetRequest(), false);
  assert.ok(home.lines.includes('info: Garage: reachable again'));
});

test('garage door: opening presses the relay once and the door ends up open', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [
    { name: 'Door', host: mock.host, type: 'garageDoor', pulseSeconds: 0.2, doorTravelSeconds: 1 },
  ]);
  const accessory = home.registered[0];
  const door = home.doorOf(accessory);
  const { CurrentDoorState, TargetDoorState } = home.Characteristic;
  assert.equal(await door.current.handleGetRequest(), CurrentDoorState.CLOSED);
  assert.equal(await door.target.handleGetRequest(), TargetDoorState.CLOSED);

  await door.target.handleSetRequest(TargetDoorState.OPEN);

  assert.deepEqual(mock.lastSet, { on: true, toggleAfter: 0.2 });
  assert.equal(door.current.value, CurrentDoorState.OPENING);
  assert.equal(accessory.context.doorClosed, false);

  // Asking for the same thing again must not press the button a second time.
  const presses = () => mock.requests.filter((url) => url.includes('on=true')).length;
  await door.target.handleSetRequest(TargetDoorState.OPEN);
  assert.equal(presses(), 1);

  await sleep(1150);
  assert.equal(door.current.value, CurrentDoorState.OPEN);
  assert.equal(mock.output, false);

  await door.target.handleSetRequest(TargetDoorState.CLOSED);
  assert.equal(presses(), 2);
  assert.equal(door.current.value, CurrentDoorState.CLOSING);
  await sleep(1150);
  assert.equal(door.current.value, CurrentDoorState.CLOSED);
  assert.equal(accessory.context.doorClosed, true);
});

test('garage door: a failed press leaves the door where it was', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ host: mock.host, type: 'garageDoor' }]);
  const door = home.doorOf(home.registered[0]);
  const { CurrentDoorState, TargetDoorState } = home.Characteristic;
  await sleep(50);
  mock.failNext = 1;

  await assert.rejects(door.target.handleSetRequest(TargetDoorState.OPEN), (status) => status === home.failure);

  assert.equal(await door.current.handleGetRequest(), CurrentDoorState.CLOSED);
  assert.equal(await door.target.handleGetRequest(), TargetDoorState.CLOSED);
});

test('garage door: remembers that it was open across a restart', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const devices = [{ host: mock.host, type: 'garageDoor', doorTravelSeconds: 1 }];
  const first = await boot(t, devices);
  const accessory = first.registered[0];
  await first.doorOf(accessory).target.handleSetRequest(first.Characteristic.TargetDoorState.OPEN);
  first.api.signalShutdown();

  const second = await boot(t, devices, [accessory]);

  assert.equal(second.registered.length, 0, 'the remembered accessory is reused');
  const door = second.doorOf(accessory);
  assert.equal(await door.current.handleGetRequest(), second.Characteristic.CurrentDoorState.OPEN);
  assert.equal(await door.target.handleGetRequest(), second.Characteristic.TargetDoorState.OPEN);
});

const pressesOf = (mock) => mock.requests.filter((url) => url.includes('on=true')).length;

test('self-closing door: Home shows it closed again without a second press', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [
    { name: 'Gate', host: mock.host, type: 'garageDoor', pulseSeconds: 0.2, doorTravelSeconds: 1, autoCloseSeconds: 0.6 },
  ]);
  const accessory = home.registered[0];
  const door = home.doorOf(accessory);
  const { CurrentDoorState, TargetDoorState } = home.Characteristic;

  await door.target.handleSetRequest(TargetDoorState.OPEN);
  assert.equal(pressesOf(mock), 1);
  assert.equal(door.current.value, CurrentDoorState.OPENING);
  await sleep(800);
  assert.equal(door.current.value, CurrentDoorState.CLOSED);
  assert.equal(door.target.value, TargetDoorState.CLOSED);
  assert.equal(accessory.context.doorClosed, true);
  assert.equal(pressesOf(mock), 1, 'closing by itself must not press the relay');
  assert.equal(mock.output, false);
  // The travel time ends later than the countdown and must not show it open.
  await sleep(400);
  assert.equal(door.current.value, CurrentDoorState.CLOSED);

  // The next open presses the relay again.
  await door.target.handleSetRequest(TargetDoorState.OPEN);
  assert.equal(pressesOf(mock), 2);
});

test('self-closing door: it shows open in between when it stays open long enough', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [
    { host: mock.host, type: 'garageDoor', pulseSeconds: 0.2, doorTravelSeconds: 1, autoCloseSeconds: 1.8 },
  ]);
  const door = home.doorOf(home.registered[0]);
  const { CurrentDoorState, TargetDoorState } = home.Characteristic;
  const seen = [];
  door.current.on('change', (change) => seen.push(change.newValue));

  await door.target.handleSetRequest(TargetDoorState.OPEN);
  await sleep(1250);
  assert.equal(door.current.value, CurrentDoorState.OPEN);
  assert.equal(door.target.value, TargetDoorState.OPEN);
  await sleep(750);
  assert.equal(door.current.value, CurrentDoorState.CLOSED);
  assert.deepEqual(seen, [CurrentDoorState.OPENING, CurrentDoorState.OPEN, CurrentDoorState.CLOSED]);
  assert.equal(pressesOf(mock), 1);
});

test('self-closing door: closing it in Home changes the tile and leaves the relay alone', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [
    { host: mock.host, type: 'garageDoor', pulseSeconds: 0.2, doorTravelSeconds: 1, autoCloseSeconds: 1.5 },
  ]);
  const door = home.doorOf(home.registered[0]);
  const { CurrentDoorState, TargetDoorState } = home.Characteristic;
  const seen = [];
  door.current.on('change', (change) => seen.push(change.newValue));

  await door.target.handleSetRequest(TargetDoorState.OPEN);
  await sleep(300);
  await door.target.handleSetRequest(TargetDoorState.CLOSED);

  assert.equal(pressesOf(mock), 1);
  assert.equal(door.current.value, CurrentDoorState.CLOSED);
  assert.equal(await door.target.handleGetRequest(), TargetDoorState.CLOSED);
  // Neither the travel time nor the countdown may change the tile afterwards.
  await sleep(1500);
  assert.deepEqual(seen, [CurrentDoorState.OPENING, CurrentDoorState.CLOSED]);
  assert.equal(pressesOf(mock), 1);
});

test('self-closing door: it is closed after a restart', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const devices = [{ host: mock.host, type: 'garageDoor', autoCloseSeconds: 30 }];
  const first = await boot(t, devices);
  const accessory = first.registered[0];
  await first.doorOf(accessory).target.handleSetRequest(first.Characteristic.TargetDoorState.OPEN);
  assert.equal(accessory.context.doorClosed, false);
  first.api.signalShutdown();

  const second = await boot(t, devices, [accessory]);

  const door = second.doorOf(accessory);
  assert.equal(await door.current.handleGetRequest(), second.Characteristic.CurrentDoorState.CLOSED);
  assert.equal(await door.target.handleGetRequest(), second.Characteristic.TargetDoorState.CLOSED);
  assert.equal(accessory.context.doorClosed, true);
});

test('fills in the accessory details from the device', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ name: 'Garage', host: mock.host, pollSeconds: 0 }]);
  await sleep(100);

  const { Service, Characteristic } = home.api.hap;
  const information = home.registered[0].getService(Service.AccessoryInformation);
  assert.equal(information.getCharacteristic(Characteristic.Manufacturer).value, 'Shelly');
  assert.equal(information.getCharacteristic(Characteristic.Model).value, 'S1G4');
  assert.equal(information.getCharacteristic(Characteristic.SerialNumber).value, 'AABBCCDDEEFF');
  assert.equal(information.getCharacteristic(Characteristic.FirmwareRevision).value, '1.6.2');
  assert.ok(home.lines.includes(`info: Garage: connected to shelly1g4-aabbccddeeff at ${mock.host}`));
});

test('removes accessories whose entry is gone, and changing the type makes a new one', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const first = await boot(t, [{ host: mock.host, pollSeconds: 0 }]);
  const asSwitch = first.registered[0];

  const second = await boot(t, [{ host: mock.host, type: 'garageDoor' }], [asSwitch]);

  assert.deepEqual(second.unregistered, [asSwitch]);
  assert.equal(second.registered.length, 1);
  assert.notEqual(second.registered[0].UUID, asSwitch.UUID);
});

test('skips entries it cannot use and says which', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [
    { name: 'No address' },
    { host: mock.host, type: 'gate' },
    { name: 'Good', host: mock.host, pollSeconds: 0 },
    { name: 'Twice', host: mock.host, pollSeconds: 0 },
  ]);

  assert.equal(home.registered.length, 1);
  assert.equal(home.registered[0].displayName, 'Good');
  assert.ok(home.lines.includes('error: Device 1 has no "host" (the IP address of the Shelly). It was skipped.'));
  assert.ok(home.lines.includes('error: Device 2 has the unknown type "gate" (use "switch" or "garageDoor"). It was skipped.'));
  assert.ok(home.lines.some((line) => /^warn: Twice: .* is listed twice/.test(line)));
});

test('reads settings with sensible defaults', () => {
  assert.deepEqual(readDevice({ host: ' http://192.168.1.50/ ' }), {
    name: 'Shelly 192.168.1.50',
    host: '192.168.1.50',
    type: 'switch',
    channel: 0,
    password: '',
    pulseSeconds: 2,
    pollSeconds: 5,
    doorTravelSeconds: 15,
    autoCloseSeconds: 0,
  });
  assert.equal(readDevice({ host: 'h', type: 'garageDoor', autoCloseSeconds: '45' }).autoCloseSeconds, 45);
  assert.equal(readDevice({ host: 'h', type: 'garageDoor', autoCloseSeconds: -5 }).autoCloseSeconds, 0);
  assert.equal(readDevice({ host: 'h', type: 'garageDoor', pulseSeconds: 0 }).pulseSeconds, 1);
  assert.equal(readDevice({ host: 'h', pulseSeconds: '3.5' }).pulseSeconds, 3.5);
  assert.equal(readDevice({ host: 'h', pollSeconds: 0 }).pollSeconds, 0);
  assert.equal(readDevice({ host: 'h', pollSeconds: 0.2 }).pollSeconds, 1);
});

test('times longer than a day are cut to a day, in the settings form and in the plugin', () => {
  const notes = [];
  const device = readDevice(
    { host: 'h', type: 'garageDoor', pulseSeconds: 1e7, pollSeconds: 1e7, doorTravelSeconds: 1e7, autoCloseSeconds: 1e7 },
    notes,
  );

  assert.deepEqual(
    [device.pulseSeconds, device.pollSeconds, device.doorTravelSeconds, device.autoCloseSeconds],
    [MAX_SECONDS, MAX_SECONDS, MAX_SECONDS, MAX_SECONDS],
  );
  assert.equal(notes.length, 4);
  assert.equal(notes[0], '"pulseSeconds" is 10000000, but the longest time allowed is 86400 seconds (one day). 86400 is used.');
  assert.ok(MAX_SECONDS * 1000 < 2 ** 31, 'a Node timer can wait that long');

  const fields = require('../config.schema.json').schema.properties.devices.items.properties;
  for (const key of ['pulseSeconds', 'pollSeconds', 'doorTravelSeconds', 'autoCloseSeconds']) {
    assert.equal(fields[key].maximum, MAX_SECONDS, `${key} in the settings form`);
  }
});

test('says so when a time in the settings was too long', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const home = await boot(t, [{ name: 'Light', host: mock.host, pulseSeconds: 5000000, pollSeconds: 0 }]);

  assert.ok(
    home.lines.includes(
      'warn: Light: "pulseSeconds" is 5000000, but the longest time allowed is 86400 seconds (one day). 86400 is used.',
    ),
  );
  await home.switchOf(home.registered[0]).handleSetRequest(true);
  assert.deepEqual(mock.lastSet, { on: true, toggleAfter: 86400 });
});

const portOf = (mock) => Number(mock.host.split(':')[1]);

test('a Shelly with a new address keeps its accessory', async (t) => {
  const before = await startMockShelly();
  const first = await boot(t, [{ name: 'Gate', host: before.host, pollSeconds: 0 }]);
  const accessory = first.registered[0];
  await sleep(100); // the Shelly has said who it is
  assert.equal(accessory.context.shellyId, 'shelly1g4-aabbccddeeff');
  first.api.signalShutdown();
  await before.close();

  const after = await startMockShelly(); // the same Shelly at another address
  t.after(() => after.close());
  const second = await boot(t, [{ name: 'Gate', host: after.host, pollSeconds: 0 }], [accessory]);
  await sleep(100);

  assert.equal(second.registered.length, 0);
  assert.equal(second.unregistered.length, 0);
  assert.equal(accessory.context.host, after.host);
  assert.ok(
    second.lines.includes(
      `info: Gate: shelly1g4-aabbccddeeff moved from ${before.host} to ${after.host}. Its accessory in Home was kept.`,
    ),
  );
  await second.switchOf(accessory).handleSetRequest(true);
  assert.equal(after.output, true);
  second.api.signalShutdown();

  // From then on it is found by the new address, without asking the Shelly.
  const third = await boot(t, [{ name: 'Gate', host: after.host, pollSeconds: 0 }], [accessory]);
  assert.equal(third.registered.length, 0);
  assert.equal(third.unregistered.length, 0);
  assert.equal(await third.switchOf(accessory).handleGetRequest(), false);
});

test('a garage door with a new address keeps its accessory and what it showed', async (t) => {
  const before = await startMockShelly();
  const settings = { name: 'Door', type: 'garageDoor', pulseSeconds: 0.2, doorTravelSeconds: 1 };
  const first = await boot(t, [{ ...settings, host: before.host }]);
  const accessory = first.registered[0];
  await first.doorOf(accessory).target.handleSetRequest(first.Characteristic.TargetDoorState.OPEN);
  first.api.signalShutdown();
  await before.close();

  const after = await startMockShelly();
  t.after(() => after.close());
  const second = await boot(t, [{ ...settings, host: after.host }], [accessory]);
  await sleep(100);

  assert.equal(second.registered.length, 0);
  assert.equal(second.unregistered.length, 0);
  const door = second.doorOf(accessory);
  assert.equal(await door.current.handleGetRequest(), second.Characteristic.CurrentDoorState.OPEN);
  await door.target.handleSetRequest(second.Characteristic.TargetDoorState.CLOSED);
  assert.deepEqual(after.lastSet, { on: true, toggleAfter: 0.2 });
});

test('another Shelly at the new address gets a new accessory', async (t) => {
  const old = await startMockShelly();
  t.after(() => old.close());
  const first = await boot(t, [{ host: old.host, pollSeconds: 0 }]);
  const accessory = first.registered[0];
  await sleep(100);
  first.api.signalShutdown();

  const other = await startMockShelly({ id: 'shelly1g4-112233445566' });
  t.after(() => other.close());
  const second = await boot(t, [{ host: other.host, pollSeconds: 0 }], [accessory]);
  assert.equal(second.registered.length, 0, 'nothing is decided before the Shelly has answered');
  assert.equal(second.unregistered.length, 0);
  await sleep(100);

  assert.deepEqual(second.unregistered, [accessory]);
  assert.equal(second.registered.length, 1);
  assert.notEqual(second.registered[0].UUID, accessory.UUID);
  assert.equal(second.registered[0].context.shellyId, 'shelly1g4-112233445566');
});

test('a remembered accessory waits while the Shelly at the new address does not answer', async (t) => {
  const before = await startMockShelly();
  const first = await boot(t, [{ name: 'Gate', host: before.host, pollSeconds: 0 }]);
  const accessory = first.registered[0];
  await sleep(100);
  first.api.signalShutdown();
  await before.close();

  // The new address, with nothing answering there yet.
  const placeholder = await startMockShelly();
  const port = portOf(placeholder);
  await placeholder.close();
  const devices = [{ name: 'Gate', host: `127.0.0.1:${port}`, pollSeconds: 0 }];
  const second = await boot(t, devices, [accessory], { retrySeconds: 0.3 });
  const on = second.switchOf(accessory);
  await sleep(100);

  assert.equal(second.registered.length, 0);
  assert.equal(second.unregistered.length, 0, 'the accessory is not dropped');
  await assert.rejects(on.handleGetRequest(), (status) => status === second.failure);
  await assert.rejects(on.handleSetRequest(true), (status) => status === second.failure);
  assert.ok(second.lines.some((line) => /^warn: Gate: cannot reach .*Home may already know this Shelly/.test(line)));

  const after = await startMockShelly({ port });
  t.after(() => after.close());
  await sleep(700);

  assert.equal(second.registered.length, 0);
  assert.equal(second.unregistered.length, 0);
  assert.equal(await on.handleGetRequest(), false);
  await on.handleSetRequest(true);
  assert.equal(after.output, true);
  assert.equal(second.lines.filter((line) => /Home may already know/.test(line)).length, 1, 'said once');
});

test('an accessory made by version 1.0 is found again and gets its address noted', async (t) => {
  const mock = await startMockShelly();
  t.after(() => mock.close());
  const devices = [{ host: mock.host, pollSeconds: 0 }];
  const first = await boot(t, devices);
  const accessory = first.registered[0];
  first.api.signalShutdown();
  for (const key of ['host', 'channel', 'type', 'shellyId']) {
    delete accessory.context[key]; // version 1.0 noted none of these
  }

  const second = await boot(t, devices, [accessory]);
  await sleep(100);

  assert.equal(second.registered.length, 0);
  assert.equal(second.unregistered.length, 0);
  assert.deepEqual(
    { ...accessory.context },
    { host: mock.host, channel: 0, type: 'switch', shellyId: 'shelly1g4-aabbccddeeff' },
  );
});

test('a new Shelly at an address another one used to have gets its own accessory', async (t) => {
  const gate = await startMockShelly();
  const oldPort = portOf(gate);
  const first = await boot(t, [{ name: 'Gate', host: gate.host, pollSeconds: 0 }]);
  const gateAccessory = first.registered[0];
  await sleep(100);
  first.api.signalShutdown();
  await gate.close();

  const moved = await startMockShelly();
  t.after(() => moved.close());
  const second = await boot(t, [{ name: 'Gate', host: moved.host, pollSeconds: 0 }], [gateAccessory]);
  await sleep(100);
  assert.equal(gateAccessory.context.host, moved.host);
  second.api.signalShutdown();

  const newcomer = await startMockShelly({ port: oldPort, id: 'shelly1g4-112233445566' });
  t.after(() => newcomer.close());
  const third = await boot(
    t,
    [
      { name: 'Gate', host: moved.host, pollSeconds: 0 },
      { name: 'Buzzer', host: newcomer.host, pollSeconds: 0 },
    ],
    [gateAccessory],
  );
  await sleep(100);

  assert.equal(third.unregistered.length, 0);
  assert.equal(third.registered.length, 1);
  assert.notEqual(third.registered[0].UUID, gateAccessory.UUID);
  await third.switchOf(third.registered[0]).handleSetRequest(true);
  assert.equal(newcomer.output, true);
  assert.equal(moved.output, false);
});
