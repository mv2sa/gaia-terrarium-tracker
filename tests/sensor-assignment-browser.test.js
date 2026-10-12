'use strict';

const express=require('express');const request=require('supertest');const {createSensorAssignmentBrowserService}=require('../lib/services/sensor-assignment-browser');const {createSensorAssignmentBrowserRouter}=require('../routes/sensor-assignment-browser');
const uuid='01234567-89ab-4cde-8123-456789abcdef',hash='a'.repeat(64),probe={channel:0,terrarium:'ambient',label:'Room'},body={operation_id:uuid,node_id:'node',base_version:hash,intent:'start_fresh',history_policy:'preserve',probes:[probe],reset_scopes:[{terrarium:'ambient',label:'Room'}],confirm_remove_all:false};
const validTerrarium = id => ['terra', 'ambient'].includes(id);
const browserDefaults = { validateTerrarium: validTerrarium };
function app(service,runtimeSchema='v8',assignmentControlsEnabled){
  const app=express();
  app.use('/api/sensors/logical-series/import', express.raw({ limit: '1mb', type: () => true }));
  app.use(express.json());
  app.use((err, req, res, next) => {
    if (err && (req.originalUrl || req.path || '').startsWith('/api/sensors/logical-series/import')) {
      res.set('Cache-Control', 'no-store');
      return res.status(400).json({ code: err.type === 'entity.too.large' || err.status === 413 ? 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' : 'SENSOR_LOGICAL_IMPORT_INVALID' });
    }
    next(err);
  });
  app.use((req,_res,next)=>{req.auth={user:{id:'owner'}};next();});
  app.use(createSensorAssignmentBrowserRouter({service,runtimeSchema,assignmentControlsEnabled}));
  app.use((_req,res)=>res.status(418).json({legacy:true}));
  return app;
}

test('service lists, requests, cancels, provisions reference first and audits redacted identifiers',()=>{const order=[],domain={listNodeMaps:jest.fn(()=>[{node_id:'node',probes:[probe]}]),request:jest.fn(()=>{order.push('request');return{result:'transition',operation_id:uuid};}),cancel:jest.fn(()=>({operation_id:uuid,phase:'cancelled'}))},withAssignmentRequest=jest.fn(fn=>fn(domain,{historyPresence:jest.fn()})),ensureReferenceZone=jest.fn(()=>order.push('reference')),audit=jest.fn(),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,referenceZoneId:'ambient',ensureReferenceZone,validateTerrarium:validTerrarium,audit});expect(service.list()).toEqual([{node_id:'node',probes:[probe]}]);withAssignmentRequest.mockClear();expect(service.request(body,'owner')).toMatchObject({result:'transition'});expect(order).toEqual(['reference','request']);expect(withAssignmentRequest).toHaveBeenCalledTimes(1);expect(service.cancel({operation_id:uuid},'owner')).toMatchObject({phase:'cancelled'});expect(audit.mock.calls).toEqual([[expect.objectContaining({event:'sensor_assignment_requested',actorUserId:'owner',operationId:uuid,nodeId:'node',requestHash:expect.stringMatching(/^[0-9a-f]{64}$/)})],[{event:'sensor_assignment_cancelled',actorUserId:'owner',outcome:'success',operationId:uuid}]]);expect(JSON.stringify(audit.mock.calls)).not.toMatch(/payload|revision|signature|credential/);});

test('service fails closed when unavailable/disabled, validates exact cancel, and reports post-commit audit failure',()=>{const unavailable=createSensorAssignmentBrowserService({withAssignmentRequest:()=>{throw Object.assign(new Error('x'),{code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',status:503,retryable:true});},controlsEnabled:true,...browserDefaults});expect(()=>unavailable.list()).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE'}));const disabled=createSensorAssignmentBrowserService({withAssignmentRequest:jest.fn(),controlsEnabled:false,...browserDefaults});expect(()=>disabled.request(body)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',retryable:true}));const domain={listNodeMaps:jest.fn(()=>[{node_id:'node',probes:[probe]}]),request:()=>({result:'no_change'}),cancel:()=>({phase:'cancelled'})},withAssignmentRequest=jest.fn(fn=>fn(domain,{historyPresence:jest.fn()})),onAuditError=jest.fn(),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,...browserDefaults,audit:()=>{throw new Error('disk');},onAuditError});expect(service.request(body,'owner')).toEqual({result:'no_change'});expect(withAssignmentRequest).toHaveBeenCalledTimes(1);expect(service.cancel({operation_id:uuid},'owner')).toMatchObject({phase:'cancelled'});expect(onAuditError).toHaveBeenNthCalledWith(1,expect.any(Error),expect.objectContaining({event:'sensor_assignment_requested',actorUserId:'owner',operationId:uuid,nodeId:'node',requestHash:expect.stringMatching(/^[0-9a-f]{64}$/)}));expect(onAuditError).toHaveBeenNthCalledWith(2,expect.any(Error),{event:'sensor_assignment_cancelled',actorUserId:'owner',outcome:'success',operationId:uuid});for(const bad of [null,{},[],{operation_id:uuid,extra:1}])expect(()=>service.cancel(bad)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_INVALID'}));});
test.each([['one_unresolved_node','SENSOR_ASSIGNMENT_OPERATION_CONFLICT'],['assignment scope is already reserved','SENSOR_ASSIGNMENT_SCOPE_CONFLICT']])('service maps SQLite %s to typed conflict',(message,code)=>{const service=createSensorAssignmentBrowserService({withAssignmentRequest:fn=>fn({listNodeMaps:()=>[{node_id:'node',probes:[probe]}],request:()=>{throw new Error(message);}}),controlsEnabled:true,validateTerrarium:validTerrarium});expect(()=>service.request(body)).toThrow(expect.objectContaining({code,status:409}));});
test('service passes through unknown storage errors including missing messages',()=>{const marker={};const service=createSensorAssignmentBrowserService({withAssignmentRequest:fn=>fn({listNodeMaps:()=>[{node_id:'node',probes:[probe]}],request:()=>{throw marker;}}),controlsEnabled:true,validateTerrarium:validTerrarium});let caught;try{service.request(body);}catch(error){caught=error;}expect(caught).toBe(marker);});

test.each([
  ['intent policy', {...body,intent:'save'}, 'SENSOR_ASSIGNMENT_CANONICAL_INVALID'],
  ['history policy', {...body,history_policy:'reset'}, 'SENSOR_ASSIGNMENT_CANONICAL_INVALID'],
  ['confirm remove all', {...body,confirm_remove_all:true}, 'SENSOR_ASSIGNMENT_CANONICAL_INVALID'],
  ['heater', {...body,reset_scopes:[{terrarium:'ambient',label:'heater'}]}, 'SENSOR_ASSIGNMENT_CANARY_INVALID'],
  ['inactive scope', {...body,reset_scopes:[{terrarium:'ambient',label:'Other'}]}, 'SENSOR_ASSIGNMENT_CANARY_INVALID'],
  ['partial desired map', {...body,probes:[]}, 'SENSOR_ASSIGNMENT_CANARY_INVALID'],
  ['changed desired map', {...body,probes:[{...probe,channel:1}]}, 'SENSOR_ASSIGNMENT_CANARY_INVALID'],
])('canary rejects %s with typed policy error',(_name,bad,code)=>{const domain={listNodeMaps:jest.fn(()=>[{node_id:'node',probes:[probe]}]),request:jest.fn()},withAssignmentRequest=jest.fn(fn=>fn(domain)),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,validateTerrarium:validTerrarium});expect(()=>service.request(bad)).toThrow(expect.objectContaining({code,status:400}));if(code==='SENSOR_ASSIGNMENT_CANARY_INVALID') expect(withAssignmentRequest).toHaveBeenCalledTimes(1); else expect(withAssignmentRequest).not.toHaveBeenCalled();expect(domain.request).not.toHaveBeenCalled();});

test.each([
  ['two active scopes', [{terrarium:'ambient',label:'Room'},{terrarium:'terra',label:'Cool'}]],
  ['heater hidden second', [{terrarium:'ambient',label:'Room'},{terrarium:'ambient',label:'heater'}]],
])('canary rejects multiple reset scopes including %s',(_name,resetScopes)=>{const second={channel:1,terrarium:'terra',label:'Cool'},domain={listNodeMaps:()=>[{node_id:'node',probes:[probe,second]}],request:jest.fn()},withAssignmentRequest=jest.fn(fn=>fn(domain)),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,validateTerrarium:validTerrarium});expect(()=>service.request({...body,probes:[probe,second],reset_scopes:resetScopes})).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_CANARY_INVALID',status:400}));expect(domain.request).not.toHaveBeenCalled();expect(withAssignmentRequest).toHaveBeenCalledTimes(1);});

test('unresolved operation on another node conflicts before domain request',()=>{const otherOperation='11234567-89ab-4cde-8123-456789abcdef',domain={listNodeMaps:jest.fn(()=>[{node_id:'node',probes:[probe]},{node_id:'other-node',probes:[probe],unresolved_operation:{operation_id:otherOperation}}]),request:jest.fn()},withAssignmentRequest=jest.fn(fn=>fn(domain)),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,validateTerrarium:validTerrarium});expect(()=>service.request(body)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_OPERATION_CONFLICT',status:409}));expect(domain.request).not.toHaveBeenCalled();expect(withAssignmentRequest).toHaveBeenCalledTimes(1);});
test.each([
  ['non-array maps', null],
  ['missing requested node', [{node_id:'other',probes:[probe]}]],
  ['missing requested probes', [{node_id:'node'}]],
  ['invalid active probes', [{node_id:'node',probes:[{channel:9,terrarium:'ambient',label:'Room'}]}]],
])('canary rejects %s before domain request',(_name,maps)=>{const domain={listNodeMaps:()=>maps,request:jest.fn()},withAssignmentRequest=jest.fn(fn=>fn(domain)),service=createSensorAssignmentBrowserService({withAssignmentRequest,controlsEnabled:true,validateTerrarium:validTerrarium});expect(()=>service.request(body)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_CANARY_INVALID',status:400}));expect(domain.request).not.toHaveBeenCalled();expect(withAssignmentRequest).toHaveBeenCalledTimes(1);});
test('canary compares the complete active map independently of probe order',()=>{const second={channel:1,terrarium:'terra',label:'Cool'},maps=[{node_id:'node',probes:[second,probe]}],domain={listNodeMaps:()=>maps,request:jest.fn(()=>({result:'transition'}))},service=createSensorAssignmentBrowserService({withAssignmentRequest:fn=>fn(domain),controlsEnabled:true,validateTerrarium:validTerrarium});expect(service.request({...body,probes:[probe,second]})).toMatchObject({result:'transition'});expect(domain.request).toHaveBeenCalledTimes(1);});
test('in-process overlapping request is rejected and the guard is released afterward',()=>{let service;let nested;const domain={listNodeMaps:()=>[{node_id:'node',probes:[probe]}],request:jest.fn(()=>{try{service.request(body);}catch(error){nested=error;}return{result:'transition'};})};service=createSensorAssignmentBrowserService({withAssignmentRequest:fn=>fn(domain),controlsEnabled:true,validateTerrarium:validTerrarium});expect(service.request(body)).toMatchObject({result:'transition'});expect(nested).toMatchObject({code:'SENSOR_ASSIGNMENT_OPERATION_CONFLICT',status:409});expect(service.request(body)).toMatchObject({result:'transition'});});
test('disabled requests fail but cancellation remains available',()=>{const cancel=jest.fn(()=>({phase:'cancelled'}));const service=createSensorAssignmentBrowserService({withAssignmentRequest:fn=>fn({cancel}),controlsEnabled:false});expect(()=>service.request(body)).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE'}));expect(service.cancel({operation_id:uuid})).toEqual({phase:'cancelled'});});

test('router preserves V7 GET fallback but intercepts PUT/cancel unavailable with no-store',async()=>{const service={list:jest.fn(),request:jest.fn(()=>{throw Object.assign(new Error('off'),{code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',status:503,retryable:true});}),cancel:jest.fn(()=>{throw Object.assign(new Error('off'),{code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',status:503,retryable:true});})},instance=app(service,'v7');const get=await request(instance).get('/api/sensors/map');expect(get.status).toBe(418);expect(get.headers['cache-control']).toBe('no-store');for(const [method,path,value] of [['put','/api/sensors/map',body],['post','/api/sensors/map/cancel',{operation_id:uuid}]]){const response=await request(instance)[method](path).send(value);expect(response.status).toBe(503);expect(response.body).toEqual({code:'SENSOR_ASSIGNMENT_V8_UNAVAILABLE',retryable:true});expect(response.headers['cache-control']).toBe('no-store');}});

test('router maps success, canonical input, conflicts and exact cancel body with no-store',async()=>{const service={list:jest.fn(()=>[{node_id:'node'}]),request:jest.fn(()=>({result:'transition'})),cancel:jest.fn(()=>({phase:'cancelled'}))},instance=app(service);let response=await request(instance).get('/api/sensors/map');expect(response.status).toBe(200);expect(response.headers['cache-control']).toBe('no-store');response=await request(instance).put('/api/sensors/map').send(body);expect(response.status).toBe(201);expect(service.request).toHaveBeenCalledWith(body,'owner');response=await request(instance).post('/api/sensors/map/cancel').send({operation_id:uuid,extra:1});expect(response.status).toBe(400);expect(response.headers['cache-control']).toBe('no-store');service.request.mockImplementationOnce(()=>{throw Object.assign(new Error('stale'),{code:'SENSOR_ASSIGNMENT_STALE_VERSION'});});expect((await request(instance).put('/api/sensors/map').send(body)).status).toBe(409);service.request.mockImplementationOnce(()=>{throw Object.assign(new Error('bad'),{code:'SENSOR_ASSIGNMENT_CANONICAL_INVALID'});});expect((await request(instance).put('/api/sensors/map').send(body)).status).toBe(400);});
test('V8 map preserves its array body, signals logical capability unavailable, and logical routes never enter service',async()=>{const maps=[{node_id:'node',probes:[probe]}],service={list:jest.fn(()=>maps),listLogicalSeries:jest.fn(),renameLogicalSeries:jest.fn(),assign:jest.fn(),reassign:jest.fn(),moveDestination:jest.fn(),exportLogicalMetadata:jest.fn(),previewLogicalMetadata:jest.fn(),applyLogicalMetadata:jest.fn()},instance=app(service,'v8');const map=await request(instance).get('/api/sensors/map');expect(map.body).toEqual(maps);expect(map.headers['x-sensor-logical-series']).toBe('unavailable');expect(map.headers['x-sensor-assignment-controls']).toBe('disabled');for(const [method,path] of [['get','/api/sensors/logical-series'],['post','/api/sensors/logical-series/series-1/rename'],['post','/api/sensors/assign'],['post','/api/sensors/reassign'],['post','/api/sensors/move/destination'],['get','/api/sensors/logical-series/export'],['post','/api/sensors/logical-series/import/preview'],['post','/api/sensors/logical-series/import/apply']]){const response=await request(instance)[method](path).send({});expect(response.status).toBe(409);expect(response.body).toEqual({code:'SENSOR_LOGICAL_SERIES_V9_REQUIRED'});}expect(service.listLogicalSeries).not.toHaveBeenCalled();expect(service.renameLogicalSeries).not.toHaveBeenCalled();expect(service.assign).not.toHaveBeenCalled();expect(service.reassign).not.toHaveBeenCalled();expect(service.moveDestination).not.toHaveBeenCalled();expect(service.exportLogicalMetadata).not.toHaveBeenCalled();expect(service.previewLogicalMetadata).not.toHaveBeenCalled();expect(service.applyLogicalMetadata).not.toHaveBeenCalled();});
test('router defaults to V7 fallback and treats empty successful result as 200',async()=>{const router=createSensorAssignmentBrowserRouter({service:{list:()=>null,request:()=>null,cancel:()=>null}}),instance=express();instance.use(express.json());instance.use(router);instance.use((_req,res)=>res.status(418).end());expect((await request(instance).get('/api/sensors/map')).status).toBe(418);const v8=app({list:()=>null,request:()=>null,cancel:()=>null});expect((await request(v8).put('/api/sensors/map').send(body)).status).toBe(200);});
test('router honors explicit status and maps unknown errors to canonical invalid',async()=>{const service={list:()=>{throw Object.assign(new Error('teapot'),{status:422,code:'SENSOR_CUSTOM'});},request:()=>{throw new Error('unknown');},cancel:()=>null},instance=app(service);expect((await request(instance).get('/api/sensors/map')).status).toBe(422);const unknown=await request(instance).put('/api/sensors/map').send(body);expect(unknown.status).toBe(400);expect(unknown.body.code).toBe('SENSOR_ASSIGNMENT_INVALID');});
test('router maps retryable error without explicit status to 503',async()=>{const instance=app({list:()=>{throw Object.assign(new Error('retry'),{code:'SENSOR_RETRY',retryable:true});},request:()=>null,cancel:()=>null});const response=await request(instance).get('/api/sensors/map');expect(response.status).toBe(503);expect(response.body).toEqual({code:'SENSOR_RETRY',retryable:true});});

function parityService(options = {}) {
  const { active = [probe], maps, historyPresence, ensureReferenceZone = jest.fn(), requestResult = { result: 'transition' } } = options;
  const validateTerrarium = Object.hasOwn(options, 'validateTerrarium') ? options.validateTerrarium : validTerrarium;
  const domain = { listNodeMaps: jest.fn(() => maps || [{ node_id: 'node', probes: active }]), request: jest.fn(() => requestResult), cancel: jest.fn(() => ({ phase: 'cancelled' })) };
  const authorityService = { historyPresence: historyPresence || jest.fn(({ probes }) => ({ probes: probes.map(item => ({ ...item, has_history: false, last: null })) })) };
  const withAssignmentRequest = jest.fn(fn => fn(domain, authorityService));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, referenceZoneId: 'ambient', ensureReferenceZone, validateTerrarium });
  return { service, domain, authorityService, withAssignmentRequest, ensureReferenceZone };
}
function saveBody(probes, extra = {}) { return { operation_id: uuid, node_id: 'node', base_version: hash, intent: 'save', history_policy: 'preserve', probes, reset_scopes: [], confirm_remove_all: false, ...extra }; }

test.each([['no-change',[probe],{result:'no_change'}],['remove',[],{result:'transition'}],['channel move',[{...probe,channel:1}],{result:'transition'}]])('routine save %s reaches domain in one scope',(_name,desired,result)=>{const value=parityService({requestResult:result});expect(value.service.request(saveBody(desired))).toEqual(result);expect(value.withAssignmentRequest).toHaveBeenCalledTimes(1);expect(value.domain.request).toHaveBeenCalledWith(expect.objectContaining({intent:'save',probes:desired}));});

test('routine save supports add/relabel/mixed changes with exact history evidence',()=>{const cool={channel:1,terrarium:'terra',label:'Cool'},warm={channel:2,terrarium:'terra',label:'Warm'},historyPresence=jest.fn(({probes})=>({probes:probes.map((item,index)=>({...item,has_history:index===0,last:index===0?'2026-08-01T00:00:00.000Z':null}))})),value=parityService({historyPresence});expect(value.service.request(saveBody([cool,warm]))).toMatchObject({result:'transition'});expect(historyPresence).toHaveBeenCalledWith({probes:[cool,warm]});expect(value.domain.request).toHaveBeenCalledTimes(1);});

test('remove-all confirmation is forwarded for domain enforcement without heater',()=>{const value=parityService();expect(value.service.request(saveBody([],{confirm_remove_all:true}))).toMatchObject({result:'transition'});expect(value.domain.request).toHaveBeenCalledWith(expect.objectContaining({probes:[],confirm_remove_all:true}));});

test.each([['remove',[]],['relabel',[{channel:0,terrarium:'ambient',label:'heater-new'}]],['channel',[{channel:1,terrarium:'ambient',label:'heater'}]],['terrarium',[{channel:0,terrarium:'terra',label:'heater'}]],['new heater',[{channel:0,terrarium:'ambient',label:'heater'},{channel:1,terrarium:'terra',label:'heater'}]]])('heater rejects %s tampering',(_name,desired)=>{const value=parityService({active:[{channel:0,terrarium:'ambient',label:'heater'}]});expect(()=>value.service.request(saveBody(desired,{confirm_remove_all:desired.length===0}))).toThrow(expect.objectContaining({code:'SENSOR_ASSIGNMENT_CANARY_INVALID'}));expect(value.domain.request).not.toHaveBeenCalled();});

test('unchanged heater may accompany another edit',()=>{const heater={channel:7,terrarium:'ambient',label:'heater'},added={channel:1,terrarium:'terra',label:'Cool'},value=parityService({active:[probe,heater]});expect(value.service.request(saveBody([heater,added]))).toMatchObject({result:'transition'});expect(value.domain.request).toHaveBeenCalledTimes(1);});

test('unknown terrarium and missing validator fail before all side effects',()=>{for(const validator of [undefined,()=>false]){const ensureReferenceZone=jest.fn(),historyPresence=jest.fn(),value=parityService({validateTerrarium:validator,ensureReferenceZone,historyPresence});expect(()=>value.service.request(saveBody([{channel:1,terrarium:'unknown',label:'X'}]))).toThrow(expect.objectContaining({code:validator?'SENSOR_TERRARIUM_UNKNOWN':'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE'}));expect(historyPresence).not.toHaveBeenCalled();expect(ensureReferenceZone).not.toHaveBeenCalled();expect(value.domain.request).not.toHaveBeenCalled();}});
test('corrupt strict registry maps to validator unavailable before all side effects',()=>{const ensureReferenceZone=jest.fn(),historyPresence=jest.fn(),value=parityService({validateTerrarium:()=>{throw Object.assign(new Error('corrupt'),{code:'REGISTRY_INVALID'})},ensureReferenceZone,historyPresence});expect(()=>value.service.request(saveBody([{channel:1,terrarium:'terra',label:'X'}]))).toThrow(expect.objectContaining({code:'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE',status:503}));expect(historyPresence).not.toHaveBeenCalled();expect(ensureReferenceZone).not.toHaveBeenCalled();expect(value.domain.request).not.toHaveBeenCalled();});

test('reference staging follows history validation and survives later domain failure',()=>{const order=[],ensureReferenceZone=jest.fn(()=>order.push('reference')),historyPresence=jest.fn(({probes})=>{order.push('history');return{probes:probes.map(item=>({...item,has_history:false,last:null}))};}),value=parityService({active:[],ensureReferenceZone,historyPresence});value.domain.request.mockImplementation(()=>{order.push('domain');throw new Error('domain failure')});expect(()=>value.service.request(saveBody([{channel:0,terrarium:'ambient',label:'Room'}]))).toThrow('domain failure');expect(order).toEqual(['history','reference','domain']);});

test.each([['missing',null],['throws',()=>{throw new Error('offline')}],['shape',()=>({})],['length',()=>({probes:[]})],['channel',({probes})=>({probes:probes.map(x=>({...x,channel:7,has_history:false,last:null}))})],['scope',({probes})=>({probes:probes.map(x=>({...x,label:'Other',has_history:false,last:null}))})],['boolean',({probes})=>({probes:probes.map(x=>({...x,has_history:1,last:null}))})],['last',({probes})=>({probes:probes.map(x=>({...x,has_history:true,last:'bad'}))})]])('history evidence %s fails closed',(_name,impl)=>{const ensureReferenceZone=jest.fn(),value=parityService({active:[],ensureReferenceZone,historyPresence:typeof impl==='function'?jest.fn(impl):undefined});if(impl===null)value.authorityService.historyPresence=undefined;expect(()=>value.service.request(saveBody([{channel:0,terrarium:'ambient',label:'Room'}]))).toThrow(expect.objectContaining({code:'SENSOR_HISTORY_PRESENCE_UNAVAILABLE',status:503}));expect(ensureReferenceZone).not.toHaveBeenCalled();expect(value.domain.request).not.toHaveBeenCalled();});

test('history evidence rejects duplicate identities',()=>{const a={channel:0,terrarium:'terra',label:'A'},b={channel:1,terrarium:'terra',label:'B'},value=parityService({active:[],historyPresence:jest.fn(()=>({probes:[{...a,has_history:false,last:null},{...a,has_history:false,last:null}]}))});expect(()=>value.service.request(saveBody([a,b]))).toThrow(expect.objectContaining({code:'SENSOR_HISTORY_PRESENCE_UNAVAILABLE'}));});

// ─── ora-21: request-scoped exact-replay before environmental validation ─────────────────────────

// Build a domain stub whose checkReplay returns a stored result for one operation, null otherwise.
function replayDomain(storedResult, operationId = uuid) {
  const domain = {
    listNodeMaps: jest.fn(() => [{ node_id: 'node', probes: [probe] }]),
    request: jest.fn(() => { throw new Error('domain.request must not be called on a replay path'); }),
    checkReplay: jest.fn((normalized, _doc) => normalized.operation_id === operationId ? storedResult : null),
    cancel: jest.fn(() => ({ phase: 'cancelled' }))
  };
  return domain;
}

test('accepted retry succeeds when registry, history, and reference are all unavailable', () => {
  // Simulate: first request was accepted (result stored as 'transition'). On retry, the
  // registry throws, historyPresence is gone, and ensureReferenceZone throws. The pre-flight
  // replay check should short-circuit all of that and return the durable result unchanged.
  const stored = { operation_id: uuid, result: 'transition', node_version: null, transition_operation_id: uuid, replay: true };
  const domain = replayDomain(stored);
  const brokenValidator = () => { throw Object.assign(new Error('registry offline'), { code: 'REGISTRY_INVALID' }); };
  const ensureReferenceZone = jest.fn(() => { throw new Error('reference unavailable'); });
  const authorityService = { historyPresence: jest.fn(() => { throw new Error('history offline'); }) };
  const withAssignmentRequest = jest.fn(fn => fn(domain, authorityService));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, referenceZoneId: 'ambient', ensureReferenceZone, validateTerrarium: brokenValidator });
  // Retry with the exact same body that was previously accepted (start_fresh body uses uuid).
  const result = service.request(body);
  expect(result).toEqual(stored);
  expect(domain.checkReplay).toHaveBeenCalledTimes(1);
  expect(domain.request).not.toHaveBeenCalled();
  expect(authorityService.historyPresence).not.toHaveBeenCalled();
  expect(ensureReferenceZone).not.toHaveBeenCalled();
});

test('accepted save retry (no_change) replays without history or reference calls', () => {
  const stored = { operation_id: uuid, result: 'no_change', node_version: hash, transition_operation_id: null, replay: true };
  const domain = replayDomain(stored);
  const brokenValidator = () => { throw new Error('registry gone'); };
  const ensureReferenceZone = jest.fn();
  const authorityService = { historyPresence: jest.fn(() => { throw new Error('offline'); }) };
  const withAssignmentRequest = jest.fn(fn => fn(domain, authorityService));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, referenceZoneId: 'ambient', ensureReferenceZone, validateTerrarium: brokenValidator });
  expect(service.request(saveBody([probe]))).toEqual(stored);
  expect(domain.checkReplay).toHaveBeenCalledTimes(1);
  expect(domain.request).not.toHaveBeenCalled();
  expect(authorityService.historyPresence).not.toHaveBeenCalled();
  expect(ensureReferenceZone).not.toHaveBeenCalled();
});

test('new request (checkReplay returns null) still fails closed when registry is broken', () => {
  // checkReplay returns null → this is a genuinely new operation → environmental validation runs.
  const domain = replayDomain(null /* not found */);
  domain.listNodeMaps = jest.fn(() => [{ node_id: 'node', probes: [probe] }]);
  const brokenValidator = () => { throw Object.assign(new Error('registry offline'), { code: 'REGISTRY_INVALID' }); };
  const withAssignmentRequest = jest.fn(fn => fn(domain, {}));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, referenceZoneId: 'ambient', validateTerrarium: brokenValidator });
  // start_fresh body: probe terrarium is 'ambient' = referenceZoneId, so terrarium check is skipped,
  // but the parity map check requires listNodeMaps to have the right node — use saveBody with a
  // non-reference terrarium probe to actually trigger the validator.
  const differentUuid = '21234567-89ab-4cde-8123-456789abcdef';
  domain.checkReplay = jest.fn(normalized => normalized.operation_id === differentUuid ? null : null);
  expect(() => service.request({ ...saveBody([{ channel: 1, terrarium: 'terra', label: 'X' }]), operation_id: differentUuid }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', status: 503 }));
  expect(domain.request).not.toHaveBeenCalled();
});

test('conflicting UUID (same id, different content) still throws OPERATION_CONFLICT via checkReplay', () => {
  // checkReplay detects same UUID used for different content and throws OPERATION_CONFLICT.
  const conflictError = Object.assign(new Error('Operation id was already used for different content.'), { code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT', status: 409 });
  const domain = {
    listNodeMaps: jest.fn(() => [{ node_id: 'node', probes: [probe] }]),
    request: jest.fn(),
    checkReplay: jest.fn(() => { throw conflictError; }),
    cancel: jest.fn()
  };
  const withAssignmentRequest = jest.fn(fn => fn(domain, {}));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, validateTerrarium: validTerrarium });
  expect(() => service.request(body)).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT', status: 409 }));
  expect(domain.request).not.toHaveBeenCalled();
});

test('domain without checkReplay (legacy stub) falls through to full validation path', () => {
  // Ensures backward compatibility: if domain does not expose checkReplay the service
  // continues to run environmental validation (parity + history + reference) before domain.request.
  const domain = { listNodeMaps: jest.fn(() => [{ node_id: 'node', probes: [probe] }]), request: jest.fn(() => ({ result: 'transition' })) };
  // No checkReplay on domain.
  const withAssignmentRequest = jest.fn(fn => fn(domain, { historyPresence: jest.fn(({ probes }) => ({ probes: probes.map(p => ({ ...p, has_history: false, last: null })) })) }));
  const service = createSensorAssignmentBrowserService({ withAssignmentRequest, controlsEnabled: true, referenceZoneId: 'ambient', ensureReferenceZone: jest.fn(), validateTerrarium: validTerrarium });
  expect(service.request(body)).toMatchObject({ result: 'transition' });
  expect(domain.request).toHaveBeenCalledTimes(1);
});

// ─── sensor-authority-group line-17: strict-validator unavailable branch ─────────────────────────

test('authority group validateTerrarium throws SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE when registry deps are missing', () => {
  const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
  // Construct a disabled group (no enabled flag, no filesystem I/O needed) but without
  // loadRegistry / getRegistryTerrariums, then call the exposed validateTerrarium directly.
  const mockFs = { realpathSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) };
  const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '0' }, notesDir: '/notes', authDir: '/notes/auth', fs: mockFs, Database: jest.fn() });
  // validateTerrarium is exposed on the group; calling it with a non-empty string when
  // loadRegistry/getRegistryTerrariums are absent must throw the strict-unavailable error.
  expect(() => group.validateTerrarium('terra')).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' }));
  // Empty/non-string ids must return false without reaching the registry check.
  expect(group.validateTerrarium('')).toBe(false);
  expect(group.validateTerrarium(null)).toBe(false);
});
