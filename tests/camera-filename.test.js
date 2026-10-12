'use strict';

const {
  CAMERA_PREFIX_REQUIRED,
  CAMERA_FRAME_OWNERSHIP_REQUIRED,
  terrariumHasCameraCapability,
  cameraOwnersFromRegistry,
  cameraOwnershipConfiguration,
  cameraConfigurationError,
  cameraConfigurationErrorResult,
  cameraConfigurationValidation,
  cameraFrameOwnershipErrorResult,
  cameraFrameOwnershipValidation,
  parseCameraFrameFilename,
  cameraPrefixMatchesBasename,
  classifyCameraFrame,
  resolveCameraOwner,
  selectOwnedCameraFrames
} = require('../lib/camera-filename');

const owners = [
  { id: 'alpha', cameraPrefix: 'cam' },
  { id: 'beta', cameraPrefix: 'cam2' },
  { id: 'gamma', cameraPrefix: 'camera' },
  { id: 'delta', cameraPrefix: 'cam-main' },
  { id: 'arbitrary-terrarium-42', cameraPrefix: 'North Door' }
];

test('builds camera owners only from authoritative registry entries', () => {
  expect(cameraOwnersFromRegistry()).toEqual([]);
  expect(cameraOwnersFromRegistry({})).toEqual([]);
  expect(cameraOwnersFromRegistry({
    terrariums: [
      null,
      { id: '', camera_prefix: 'empty-id' },
      { id: 'missing-prefix' },
      { id: 'blank-prefix', camera_prefix: ' ' },
      { id: 'disabled', has_camera: false },
      { id: 'demo-isolated', has_camera: true, camera_prefix: 'CAM' },
      { id: 'alpha', camera_prefix: ' cam ' }
    ]
  })).toEqual([
    { id: 'missing-prefix', cameraPrefix: null },
    { id: 'blank-prefix', cameraPrefix: null },
    { id: 'alpha', cameraPrefix: 'cam' }
  ]);
  expect(terrariumHasCameraCapability({ has_camera: false })).toBe(false);
  expect(terrariumHasCameraCapability({ has_camera: false, camera_prefix: 'history' })).toBe(true);
  expect(terrariumHasCameraCapability({ role: 'reference', camera_prefix: 'room' })).toBe(false);
  expect(terrariumHasCameraCapability({ id: 'demo-session', has_camera: true })).toBe(false);
  expect(terrariumHasCameraCapability()).toBe(true);
});

test('parses only trailing, calendar-valid camera timestamps', () => {
  expect(parseCameraFrameFilename('cam_20260713112233.jpg')).toMatchObject({
    cameraBasename: 'cam_',
    timestamp: '20260713112233',
    extension: 'jpg',
    validTimestamp: true
  });
  expect(parseCameraFrameFilename('cam-20240229112233.JPEG')).toMatchObject({
    extension: 'jpeg',
    validTimestamp: true
  });
  expect(parseCameraFrameFilename('cam_20000229112233.jpg').validTimestamp).toBe(true);
  expect(parseCameraFrameFilename('cam.jpg')).toBeNull();
  expect(parseCameraFrameFilename('cam_20260713112233.png')).toBeNull();
  expect(parseCameraFrameFilename('uploaded_20260713112233.jpg')).toBeNull();
  for (const timestamp of [
    '20230229112233',
    '19000229112233',
    '20261313112233',
    '20260431112233',
    '20260713242233',
    '20260713116033',
    '20260713112260'
  ]) {
    expect(parseCameraFrameFilename(`cam_${timestamp}.jpg`).validTimestamp).toBe(false);
  }
});

test('supports one legacy prefix-less camera without weakening multi-camera isolation', () => {
  const legacy = [{ id: 'arbitrary-owner-42', cameraPrefix: null }];
  expect(cameraOwnershipConfiguration(legacy)).toEqual({
    status: 'legacy_single_camera',
    cameraOwnerCount: 1,
    missingPrefixOwnerIds: ['arbitrary-owner-42']
  });
  expect(classifyCameraFrame('anything_20260713112233.jpg', legacy)).toMatchObject({
    status: 'owned',
    ownerId: 'arbitrary-owner-42',
    legacyFallback: true
  });
  expect(resolveCameraOwner(legacy)).toEqual(legacy[0]);
  expect(selectOwnedCameraFrames([
    'anything_20260713112233.jpg',
    'missing-timestamp.jpg',
    'uploaded_20260713112233.jpg'
  ], {
    cameraOwners: legacy,
    terrariumId: 'arbitrary-owner-42'
  }).selected).toEqual(['anything_20260713112233.jpg']);

  const mixed = [
    { id: 'legacy', cameraPrefix: null },
    { id: 'prefixed', cameraPrefix: 'north' }
  ];
  expect(classifyCameraFrame('north_20260713112233.jpg', mixed)).toMatchObject({
    status: 'owned',
    ownerId: 'prefixed'
  });
  expect(classifyCameraFrame('unknown_20260713112233.jpg', mixed)).toEqual({
    status: 'ambiguous_configuration',
    code: CAMERA_PREFIX_REQUIRED,
    ownerIds: ['legacy']
  });
  const ambiguous = selectOwnedCameraFrames(['north_20260713112233.jpg'], {
    cameraOwners: mixed,
    terrariumId: 'legacy'
  });
  expect(ambiguous).toMatchObject({
    selected: [],
    configurationError: {
      status: 'configuration_error',
      code: CAMERA_PREFIX_REQUIRED,
      missingPrefixOwnerIds: ['legacy']
    }
  });
  expect(selectOwnedCameraFrames(['north_20260713112233.jpg'], {
    cameraOwners: mixed,
    terrariumId: 'prefixed'
  }).selected).toEqual(['north_20260713112233.jpg']);
  expect(selectOwnedCameraFrames(['unknown_20260713112233.jpg'], {
    cameraOwners: mixed
  })).toMatchObject({
    configurationError: { code: CAMERA_PREFIX_REQUIRED },
    rejected: [{
      classification: { status: 'ambiguous_configuration' }
    }]
  });
  expect(selectOwnedCameraFrames(['unknown_20260713112233.jpg'], {
    cameraOwners: mixed,
    cameraPrefix: 'missing'
  })).not.toHaveProperty('configurationError');
  expect(selectOwnedCameraFrames(undefined, {
    cameraOwners: mixed,
    terrariumId: 'legacy'
  })).toMatchObject({
    selected: [],
    rejected: [],
    configurationError: { code: CAMERA_PREFIX_REQUIRED }
  });
});

test('reports multiple prefix-less cameras and no camera owners explicitly', () => {
  const prefixless = [
    { id: 'one', cameraPrefix: null },
    { id: 'two', cameraPrefix: null }
  ];
  const configuration = cameraOwnershipConfiguration(prefixless);
  expect(configuration).toMatchObject({
    status: 'configuration_error',
    code: CAMERA_PREFIX_REQUIRED,
    missingPrefixOwnerIds: ['one', 'two']
  });
  expect(cameraConfigurationError(configuration)).toMatchObject({
    code: CAMERA_PREFIX_REQUIRED,
    status: 409,
    cameraStatus: configuration
  });
  expect(cameraConfigurationErrorResult(cameraConfigurationError(configuration))).toEqual({
    status: 409,
    body: {
      error: expect.stringContaining('case-insensitively unique camera_prefix'),
      code: CAMERA_PREFIX_REQUIRED,
      camera_status: configuration
    }
  });
  expect(cameraConfigurationErrorResult(new Error('unrelated'))).toBeNull();
  expect(cameraOwnershipConfiguration([])).toEqual({
    status: 'no_camera_owners',
    cameraOwnerCount: 0,
    missingPrefixOwnerIds: []
  });
  expect(classifyCameraFrame('camera_20260713112233.jpg', [])).toEqual({ status: 'unowned' });
});

test('rejects exact and case-insensitive duplicate normalized camera prefixes', () => {
  const duplicated = [
    { id: 'arbitrary-north-42', cameraPrefix: ' North Door ' },
    { id: 'arbitrary-south-84', cameraPrefix: 'north door' },
    { id: 'safe-camera', cameraPrefix: 'south' }
  ];
  const configuration = cameraOwnershipConfiguration(duplicated);
  expect(configuration).toEqual({
    status: 'configuration_error',
    code: CAMERA_PREFIX_REQUIRED,
    cameraOwnerCount: 3,
    missingPrefixOwnerIds: [],
    ambiguousOwnerIds: ['arbitrary-north-42', 'arbitrary-south-84'],
    duplicatePrefixes: [{
      cameraPrefix: 'north door',
      ownerIds: ['arbitrary-north-42', 'arbitrary-south-84']
    }]
  });
  expect(classifyCameraFrame('NORTH DOOR_20260713112233.jpg', duplicated)).toEqual({
    status: 'ambiguous_configuration',
    code: CAMERA_PREFIX_REQUIRED,
    ownerIds: ['arbitrary-north-42', 'arbitrary-south-84']
  });
  expect(selectOwnedCameraFrames(['north door_20260713112233.jpg'], {
    cameraOwners: duplicated,
    terrariumId: 'arbitrary-north-42'
  })).toMatchObject({
    selected: [],
    configurationError: configuration
  });
  expect(selectOwnedCameraFrames(['north door_20260713112233.jpg'], {
    cameraOwners: duplicated,
    cameraPrefix: 'NORTH DOOR'
  })).toMatchObject({
    selected: [],
    configurationError: configuration
  });
  expect(selectOwnedCameraFrames(['south_20260713112233.jpg'], {
    cameraOwners: duplicated,
    terrariumId: 'safe-camera'
  }).selected).toEqual(['south_20260713112233.jpg']);

  const exact = cameraOwnershipConfiguration([
    { id: 'one', cameraPrefix: 'same' },
    { id: 'two', cameraPrefix: 'same' }
  ]);
  expect(exact.duplicatePrefixes[0].ownerIds).toEqual(['one', 'two']);
});

test('restore validation compares exact conflict groups instead of aggregate counts', () => {
  const previous = [
    { id: 'one', has_camera: true, camera_prefix: 'north' },
    { id: 'two', has_camera: true, camera_prefix: 'NORTH' },
    { id: 'three', has_camera: true },
    { id: 'four', has_camera: true }
  ];
  expect(cameraConfigurationValidation(previous, [...previous].reverse())).toBeNull();
  expect(cameraConfigurationValidation(previous, [
    { id: 'one', has_camera: true, camera_prefix: 'north' },
    { id: 'two', has_camera: true, camera_prefix: 'south' },
    { id: 'three', has_camera: true },
    { id: 'four', has_camera: true }
  ])).toBeNull();

  expect(cameraConfigurationValidation(previous, [
    { id: 'one', has_camera: true, camera_prefix: 'west' },
    { id: 'two', has_camera: true, camera_prefix: 'east' },
    { id: 'three', has_camera: true, camera_prefix: 'shared' },
    { id: 'four', has_camera: true, camera_prefix: 'SHARED' }
  ])).toMatchObject({
    status: 409,
    body: {
      camera_status: {
        duplicatePrefixes: [{ cameraPrefix: 'shared', ownerIds: ['three', 'four'] }]
      }
    }
  });

  expect(cameraConfigurationValidation(previous, [
    { id: 'one', has_camera: true, camera_prefix: 'north' },
    { id: 'two', has_camera: true, camera_prefix: 'NORTH' },
    { id: 'three', has_camera: true }
  ])).toMatchObject({
    status: 409,
    body: { camera_status: { missingPrefixOwnerIds: ['three'] } }
  });
});

test('returns structured ownership errors and accepts only an exact requested owner', () => {
  expect(cameraFrameOwnershipValidation(
    'cam_20260713112233.jpg',
    owners,
    'alpha'
  )).toBeNull();
  expect(cameraFrameOwnershipValidation(
    'cam_20260713112233.jpg',
    owners,
    'beta'
  )).toEqual({
    status: 409,
    body: {
      error: expect.stringContaining('selected terrarium'),
      code: CAMERA_FRAME_OWNERSHIP_REQUIRED,
      camera_status: { status: 'other_camera' }
    }
  });
  expect(cameraFrameOwnershipValidation('bad.jpg', owners, 'alpha')).toMatchObject({
    status: 400,
    body: { camera_status: { status: 'invalid_filename' } }
  });
  expect(cameraFrameOwnershipValidation('cam_20260713112233.jpg', owners)).toMatchObject({
    status: 400,
    body: { camera_status: { status: 'invalid_camera_scope' } }
  });
  expect(cameraFrameOwnershipErrorResult()).toMatchObject({
    status: 400,
    body: { camera_status: { status: 'invalid_camera_scope' } }
  });
  expect(cameraFrameOwnershipErrorResult({
    status: 'ambiguous_configuration',
    code: CAMERA_PREFIX_REQUIRED
  })).toMatchObject({
    status: 409,
    body: { camera_status: { code: CAMERA_PREFIX_REQUIRED } }
  });
});

test('matches exact or delimited prefixes without accepting prefix collisions', () => {
  expect(cameraPrefixMatchesBasename('cam', 'cam')).toBe(true);
  expect(cameraPrefixMatchesBasename('CAM frame_', 'cam')).toBe(true);
  expect(cameraPrefixMatchesBasename('cam_frame_', 'cam')).toBe(true);
  expect(cameraPrefixMatchesBasename('cam-frame-', 'cam')).toBe(true);
  expect(cameraPrefixMatchesBasename('cam.frame.', 'cam')).toBe(true);
  expect(cameraPrefixMatchesBasename('cam2_', 'cam')).toBe(false);
  expect(cameraPrefixMatchesBasename('camera_', 'cam')).toBe(false);
  expect(cameraPrefixMatchesBasename('cam_', '')).toBe(false);
  expect(cameraPrefixMatchesBasename('other_', 'cam')).toBe(false);
});

test('classifies ownership with longest delimited prefix and explicit rejection states', () => {
  expect(classifyCameraFrame('cam20260713112233.jpg', owners)).toMatchObject({
    status: 'owned',
    ownerId: 'alpha'
  });
  expect(classifyCameraFrame('cam2_20260713112233.jpg', owners)).toMatchObject({
    status: 'owned',
    ownerId: 'beta'
  });
  expect(classifyCameraFrame('camera 20260713112233.jpg', owners)).toMatchObject({
    status: 'owned',
    ownerId: 'gamma'
  });
  expect(classifyCameraFrame('cam-main_20260713112233.jpg', owners)).toMatchObject({
    status: 'owned',
    ownerId: 'delta'
  });
  expect(classifyCameraFrame('North Door_20260713112233.jpg', owners)).toMatchObject({
    status: 'owned',
    ownerId: 'arbitrary-terrarium-42'
  });
  expect(classifyCameraFrame('not-a-frame.jpg', owners)).toEqual({ status: 'invalid_filename' });
  expect(classifyCameraFrame('cam_20260230112233.jpg', owners)).toMatchObject({ status: 'invalid_timestamp' });
  expect(classifyCameraFrame('cam_20260712112233.jpg', owners, {
    expectedDate: '2026-07-13'
  })).toMatchObject({ status: 'date_mismatch' });
  expect(classifyCameraFrame('unknown_20260713112233.jpg', owners)).toEqual({ status: 'unowned' });
  expect(classifyCameraFrame('cam_20260713112233.jpg')).toEqual({ status: 'unowned' });
  expect(classifyCameraFrame('same_20260713112233.jpg', [
    { id: 'one', cameraPrefix: 'same' },
    { id: 'two', cameraPrefix: 'same' }
  ])).toEqual({
    status: 'ambiguous_configuration',
    code: CAMERA_PREFIX_REQUIRED,
    ownerIds: ['one', 'two']
  });
});

test('selects frames only for one exact registry camera owner', () => {
  expect(resolveCameraOwner(owners, { terrariumId: 'beta' })).toEqual(owners[1]);
  expect(resolveCameraOwner(owners, { cameraPrefix: 'CAM2' })).toEqual(owners[1]);
  expect(resolveCameraOwner(owners)).toBeNull();
  expect(resolveCameraOwner(undefined, { cameraPrefix: 'cam' })).toBeNull();
  expect(resolveCameraOwner(owners, { cameraPrefix: 'missing' })).toBeNull();

  const files = [
    'cam2_20260713110000.jpg',
    'cam_20260713110100.jpg',
    'cam2_missing.jpg'
  ];
  expect(selectOwnedCameraFrames(files, {
    cameraOwners: owners,
    terrariumId: 'beta',
    expectedDate: '2026-07-13'
  })).toEqual({
    selected: ['cam2_20260713110000.jpg'],
    rejected: [
      {
        filename: 'cam_20260713110100.jpg',
        classification: { status: 'other_camera', ownerId: 'alpha' }
      },
      {
        filename: 'cam2_missing.jpg',
        classification: { status: 'invalid_filename' }
      }
    ]
  });
  expect(selectOwnedCameraFrames(files, {
    cameraOwners: owners,
    cameraPrefix: 'missing'
  })).toEqual({
    selected: [],
    rejected: files.map(filename => ({
      filename,
      classification: { status: 'invalid_camera_scope' }
    }))
  });
  expect(selectOwnedCameraFrames(undefined, {
    cameraOwners: owners,
    cameraPrefix: 'missing'
  })).toEqual({ selected: [], rejected: [] });
});
