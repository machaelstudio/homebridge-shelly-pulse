'use strict';

const { ShellyRelay } = require('./shelly');
const { PulseSwitch } = require('./pulse-switch');
const { GarageDoor } = require('./garage-door');

const PLUGIN_NAME = 'homebridge-shelly-pulse';
const PLATFORM_NAME = 'ShellyPulse';

// The longest time a setting may hold: one day. Node's timers fire at once
// when asked to wait longer than about 24.8 days, so every time has a limit.
const MAX_SECONDS = 86400;

// How often a Shelly that does not answer is asked again, while an accessory
// Home already has waits to learn whether it belongs to that Shelly.
const RETRY_SECONDS = 15;

function numberOr(value, fallback) {
  const number = Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(number) ? fallback : number;
}

// Turns one entry of the "devices" setting into the values the plugin uses.
// Throws with the reason when the entry cannot be used. Values that had to be
// changed are explained in `notes`.
function readDevice(raw, notes = []) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('is not a settings entry');
  }
  const host = String(raw.host || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!host) {
    throw new Error('has no "host" (the IP address of the Shelly)');
  }
  const type = raw.type === undefined || raw.type === '' ? 'switch' : raw.type;
  if (type !== 'switch' && type !== 'garageDoor') {
    throw new Error(`has the unknown type "${type}" (use "switch" or "garageDoor")`);
  }

  const seconds = (key, fallback, least) => {
    const value = Math.max(least, numberOr(raw[key], fallback));
    if (value > MAX_SECONDS) {
      notes.push(`"${key}" is ${value}, but the longest time allowed is ${MAX_SECONDS} seconds (one day). ${MAX_SECONDS} is used.`);
      return MAX_SECONDS;
    }
    return value;
  };

  let pulseSeconds = seconds('pulseSeconds', 2, 0);
  if (type === 'garageDoor' && pulseSeconds === 0) {
    pulseSeconds = 1; // a garage door button always has to be let go again
  }
  const pollSeconds = seconds('pollSeconds', 5, 0);

  return {
    name: String(raw.name || '').trim() || `Shelly ${host}`,
    host,
    type,
    channel: Math.max(0, Math.trunc(numberOr(raw.channel, 0))),
    password: String(raw.password || ''),
    pulseSeconds,
    pollSeconds: pollSeconds === 0 ? 0 : Math.max(1, pollSeconds),
    doorTravelSeconds: seconds('doorTravelSeconds', 15, 1),
    autoCloseSeconds: seconds('autoCloseSeconds', 0, 0),
  };
}

// Whether a remembered accessory could be this entry's Shelly at an address
// it had before. Only an accessory whose Shelly once answered can be.
function couldBe(accessory, device) {
  const { shellyId, channel, type } = accessory.context;
  return Boolean(shellyId) && channel === device.channel && type === device.type;
}

class ShellyPulsePlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.accessories = new Map(); // every accessory of this plugin that Homebridge knows, by UUID
    this.inUse = new Set(); // the UUIDs of those that belong to a settings entry
    this.waiting = []; // entries whose Shelly has to answer before their accessory is known
    this.handlers = [];
    this.retrySeconds = RETRY_SECONDS;
    this.retryTimers = new Set();
    this.stopped = false;

    api.on('didFinishLaunching', () => this.setUp());
    api.on('shutdown', () => this.stop());
  }

  // Homebridge hands over each accessory it remembered from the last run.
  configureAccessory(accessory) {
    this.accessories.set(accessory.UUID, accessory);
  }

  stop() {
    this.stopped = true;
    this.retryTimers.forEach((timer) => clearTimeout(timer));
    this.retryTimers.clear();
    this.handlers.forEach((handler) => handler.stop());
  }

  setUp() {
    const entries = Array.isArray(this.config.devices) ? this.config.devices : [];
    const listed = new Set();
    const unmatched = [];

    entries.forEach((raw, index) => {
      const notes = [];
      let device;
      try {
        device = readDevice(raw, notes);
      } catch (err) {
        this.log.error(`Device ${index + 1} ${err.message}. It was skipped.`);
        return;
      }
      notes.forEach((note) => this.log.warn(`${device.name}: ${note}`));

      const place = `${device.host}|${device.channel}|${device.type}`;
      if (listed.has(place)) {
        this.log.warn(`${device.name}: ${device.host} channel ${device.channel} is listed twice. The second entry was skipped.`);
        return;
      }
      listed.add(place);

      const known = this.spare().find((accessory) => this.isFor(accessory, device));
      if (known) {
        this.attach(known, device);
      } else {
        unmatched.push(device);
      }
    });

    // An entry without an accessory is either new, or a Shelly that Home
    // already knows and that has a new address. Only the Shelly can tell, so
    // where a remembered accessory could be meant, the entry waits for it.
    for (const device of unmatched) {
      if (this.spare().some((accessory) => couldBe(accessory, device))) {
        this.waiting.push(device);
      } else {
        this.attach(this.create(device), device);
      }
    }
    this.tidy();
    this.waiting.forEach((device) => this.resolve(device, this.relayFor(device)));

    if (listed.size === 0) {
      this.log.warn('No Shelly is set up yet. Add one in the plugin settings.');
    }
  }

  relayFor(device) {
    return new ShellyRelay({ host: device.host, channel: device.channel, password: device.password });
  }

  // The remembered accessories that no settings entry uses.
  spare() {
    return [...this.accessories.values()].filter((accessory) => !this.inUse.has(accessory.UUID));
  }

  // What the id of a new accessory is made from: the address in the settings.
  seedFor(device) {
    return `${PLUGIN_NAME}:${device.host}:${device.channel}:${device.type}`;
  }

  // Whether a remembered accessory belongs to this settings entry.
  isFor(accessory, device) {
    const { host, channel, type } = accessory.context;
    if (host !== undefined) {
      return host === device.host && channel === device.channel && type === device.type;
    }
    // Made by version 1.0, which did not note the address on the accessory.
    return accessory.UUID === this.api.hap.uuid.generate(this.seedFor(device));
  }

  // The type is part of the identity: Home gets a new accessory when a switch
  // becomes a garage door, instead of one that changed shape.
  create(device) {
    const { generate } = this.api.hap.uuid;
    const seed = this.seedFor(device);
    let uuid = generate(seed);
    // An accessory that moved keeps the id made from its first address, and
    // another Shelly may have that address by now.
    for (let n = 2; this.accessories.has(uuid); n += 1) {
      uuid = generate(`${seed}:${n}`);
    }
    return new this.api.platformAccessory(device.name, uuid);
  }

  // Connects an accessory to its settings entry and its Shelly.
  attach(accessory, device, relay = this.relayFor(device)) {
    const { Service, Characteristic } = this.api.hap;
    const isNew = !this.accessories.has(accessory.UUID);
    this.accessories.set(accessory.UUID, accessory);
    this.inUse.add(accessory.UUID);

    // Noted on the accessory, so the entry finds it again after a restart.
    const { context } = accessory;
    const changed = context.host !== device.host || context.channel !== device.channel || context.type !== device.type;
    context.host = device.host;
    context.channel = device.channel;
    context.type = device.type;

    accessory.getService(Service.AccessoryInformation).setCharacteristic(Characteristic.Manufacturer, 'Shelly');
    relay.onIdentified = (found) => this.describe(accessory, device, found);
    const Handler = device.type === 'garageDoor' ? GarageDoor : PulseSwitch;
    this.handlers.push(new Handler(this, accessory, device, relay));

    if (isNew) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else if (changed) {
      this.api.updatePlatformAccessories([accessory]);
    }

    if (relay.device) {
      this.describe(accessory, device, relay.device);
    } else {
      relay.identify().catch((err) => {
        this.log.warn(`${device.name}: ${err.message}. The plugin keeps trying.`);
      });
    }
  }

  // Fills in the accessory's model, serial number and firmware from the
  // device, and notes which Shelly it is: that is how the accessory is found
  // again when the Shelly gets a new address.
  describe(accessory, device, found) {
    if (this.stopped) {
      return;
    }
    try {
      const { Service, Characteristic } = this.api.hap;
      const information = accessory.getService(Service.AccessoryInformation);
      information.setCharacteristic(Characteristic.Model, found.model);
      information.setCharacteristic(Characteristic.SerialNumber, found.mac || found.id);
      const version = /\d+\.\d+(\.\d+)?/.exec(found.firmware);
      if (version) {
        information.setCharacteristic(Characteristic.FirmwareRevision, version[0]);
      }
      if (accessory.context.shellyId !== found.id) {
        accessory.context.shellyId = found.id;
        this.api.updatePlatformAccessories([accessory]);
      }
      this.log.info(`${device.name}: connected to ${found.id} at ${device.host}`);
    } catch (err) {
      this.log.warn(`${device.name}: could not note the details of ${found.id}: ${err.message}`);
    }
  }

  // Asks the Shelly at a waiting entry's address who it is. If Home already
  // has an accessory for that Shelly, from an older address, the entry gets
  // that one, with its room and automations. Otherwise it gets a new one.
  async resolve(device, relay) {
    let found;
    try {
      found = await relay.identify();
    } catch (err) {
      if (this.stopped) {
        return;
      }
      if (!device.asked) {
        device.asked = true;
        this.log.warn(
          `${device.name}: ${err.message}. Home may already know this Shelly from another address, ` +
            'so its accessory is set up as soon as it answers.',
        );
      }
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        this.resolve(device, relay);
      }, this.retrySeconds * 1000);
      this.retryTimers.add(timer);
      return;
    }
    if (this.stopped) {
      return;
    }

    this.waiting = this.waiting.filter((other) => other !== device);
    const previous = this.spare().find(
      (accessory) => couldBe(accessory, device) && accessory.context.shellyId === found.id,
    );
    if (previous) {
      this.log.info(
        `${device.name}: ${found.id} moved from ${previous.context.host} to ${device.host}. Its accessory in Home was kept.`,
      );
      this.attach(previous, device, relay);
    } else {
      this.attach(this.create(device), device, relay);
    }
    this.tidy();
  }

  // Removes the remembered accessories that no entry uses or may still claim.
  // The ones an entry may still claim show "No Response" in the meantime.
  tidy() {
    const spare = this.spare();
    const kept = spare.filter((accessory) => this.waiting.some((device) => couldBe(accessory, device)));
    const gone = spare.filter((accessory) => !kept.includes(accessory));
    if (gone.length > 0) {
      gone.forEach((accessory) => this.accessories.delete(accessory.UUID));
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, gone);
      this.log.info(`Removed ${gone.length} accessory(ies) that are no longer in the settings.`);
    }
    kept.forEach((accessory) => this.hold(accessory));
  }

  hold(accessory) {
    const { Service, Characteristic, HapStatusError, HAPStatus } = this.api.hap;
    const fail = () => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    if (accessory.context.type === 'garageDoor') {
      const service = accessory.getService(Service.GarageDoorOpener);
      if (service) {
        service.getCharacteristic(Characteristic.CurrentDoorState).onGet(fail);
        service.getCharacteristic(Characteristic.TargetDoorState).onGet(fail).onSet(fail);
      }
    } else {
      const service = accessory.getService(Service.Switch);
      if (service) {
        service.getCharacteristic(Characteristic.On).onGet(fail).onSet(fail);
      }
    }
  }
}

module.exports = { ShellyPulsePlatform, readDevice, PLUGIN_NAME, PLATFORM_NAME, MAX_SECONDS };
