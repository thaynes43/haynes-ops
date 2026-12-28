#!/usr/bin/env python3
"""Finite source/import/closed-manifest fixtures. No network, PG or live corpus."""
import ast
import base64
import copy
import contextlib
import datetime
import io
import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import bootstrap_payload
import pipeline_pins as pins
import prepare
import candidate_qualification as qualification


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    value = importlib.util.module_from_spec(spec); spec.loader.exec_module(value); return value


helper = load('successor_checkpoint', 'checkpoint-copy-job.py')
host = load('successor_live_host', 'run-live-byte-baseline.py')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def assignments(path):
    result = {}
    for node in ast.parse(path.read_bytes()).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try: result[node.targets[0].id] = ast.literal_eval(node.value)
            except (ValueError, TypeError): pass
    return result


class PipelineCases(unittest.TestCase):
    def test_reviewed_cephfs_profile_refuses_foreign_identity_or_changed_source(self):
        guard = load('finite_normal_profiles', 'publisher-scope-guard.py')
        profiles = guard.normal_profiles()
        self.assertEqual(len(profiles), 145)
        row = copy.deepcopy(profiles['572bd232-c8b4-4caa-8a68-8bdc8b0891eb'])
        entry = row['source_mounts'][0]; binding = entry['claim_binding']
        # A finite model exercises the real matcher; it is never a live Pod proof.
        pod = {'metadata': {'namespace': row['namespace'], 'name': row['pod_name'],
                            'uid': row['pod_uid'], 'ownerReferences': row['direct_owner_references']},
               'spec': {'nodeName': row['node'],
                        'containers': [{'name': entry['container'], 'image': row['images'][entry['container']],
                                        'volumeMounts': [entry['mount']]}],
                        'volumes': [{'name': entry['mount']['name'],
                                     'persistentVolumeClaim': {'claimName': binding['claim_name']}}]},
               'status': {kind: [{'name': name, 'imageID': image} for name, image in values.items()]
                          for kind, values in row['captured_image_ids'].items()}}
        row['full_spec_sha256'] = guard.digest(pod['spec'])
        fixture = {row['pod_uid']: row}
        key = (row['namespace'], binding['claim_name'])
        storage = {key: {'claim_uid': binding['claim_uid'], 'pv_uid': binding['pv_uid'],
                         'source': copy.deepcopy(entry['source'])}}
        self.assertFalse(guard.possible_ebooks_mount(pod, entry['mount'], storage,
                         profiles=fixture, container_name=entry['container']))
        foreign = copy.deepcopy(pod); foreign['metadata']['uid'] = 'different-pod-same-cephfs-driver'
        with self.assertRaisesRegex(guard.Refused, 'unclassified'):
            guard.possible_ebooks_mount(foreign, entry['mount'], storage,
                                       profiles=fixture, container_name=entry['container'])
        changed = copy.deepcopy(storage)
        changed[key]['source']['csi']['volumeAttributes']['subvolumePath'] = '/different-subvolume'
        with self.assertRaisesRegex(guard.Refused, 'physical source changed'):
            guard.possible_ebooks_mount(pod, entry['mount'], changed,
                                       profiles=fixture, container_name=entry['container'])
        legacy_image = copy.deepcopy(pod)
        legacy_image['status']['containerStatuses'][0]['imageID'] = None
        with self.assertRaisesRegex(guard.Refused, 'actual imageID changed or missing'):
            guard.possible_ebooks_mount(legacy_image, entry['mount'], storage,
                                       profiles=fixture, container_name=entry['container'])

    def test_unstarted_profile_requires_pending_and_no_container_statuses(self):
        guard = load('finite_unstarted_profile', 'publisher-scope-guard.py')
        row = copy.deepcopy(guard.normal_profiles()['01f14cb4-f359-491b-b523-92c3b32404dd'])
        self.assertTrue(row['unstarted_snapshot'])
        self.assertEqual(sum(len(values) for values in row['captured_image_ids'].values()), 7)
        self.assertTrue(all(image is None for values in row['captured_image_ids'].values()
                           for image in values.values()))
        entry = row['source_mounts'][0]
        pod = {'metadata': {'namespace': row['namespace'], 'name': row['pod_name'],
                            'uid': row['pod_uid'], 'ownerReferences': row['direct_owner_references']},
               'spec': {'nodeName': row['node'],
                        'containers': [{'name': name, 'image': row['images'][name]}
                                       for name in row['captured_image_ids']['containerStatuses']],
                        'initContainers': [{'name': name, 'image': row['images'][name]}
                                           for name in row['captured_image_ids']['initContainerStatuses']],
                        'volumes': [{'name': entry['mount']['name'], **entry['source']}]},
               'status': {'phase': 'Pending'}}
        pod['spec']['containers'][0]['volumeMounts'] = [entry['mount']]
        row['full_spec_sha256'] = guard.digest(pod['spec'])
        fixture = {row['pod_uid']: row}
        self.assertFalse(guard.possible_ebooks_mount(pod, entry['mount'], {},
                         profiles=fixture, container_name=entry['container']))
        variants = {'Running without IDs': copy.deepcopy(pod), 'foreign UID': copy.deepcopy(pod),
                    'changed full spec': copy.deepcopy(pod), 'changed source': copy.deepcopy(pod)}
        variants['Running without IDs']['status']['phase'] = 'Running'
        variants['foreign UID']['metadata']['uid'] = 'foreign-cilium-pod'
        variants['changed full spec']['spec']['hostNetwork'] = False
        variants['changed source']['spec']['volumes'][0]['hostPath']['path'] = '/different-host-path'
        for kind in ('containerStatuses', 'initContainerStatuses', 'ephemeralContainerStatuses'):
            variants[kind] = copy.deepcopy(pod)
            variants[kind]['status'][kind] = [{'name': 'first-status', 'imageID': None}]
        for name, changed in variants.items():
            with self.subTest(name=name), self.assertRaises(guard.Refused):
                guard.possible_ebooks_mount(changed, entry['mount'], {},
                                           profiles=fixture, container_name=entry['container'])

    def test_fresh_publisher_assembly_includes_exact_policy_and_refuses_missing_or_changed_input(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); bundle = root / 'publisher'; bundle.mkdir()
            policy = root / 'private-approved-policy.json'
            raw = prepare.canonical({'schema': 1, 'profiles': [{'pod_uid': 'finite-pod'}]})
            expected = hashlib.sha256(raw).hexdigest()
            (bundle / 'publisher-scope-guard.py').write_text('NORMAL_PROFILE_SHA256=' + repr(expected) + '\n')
            destination = bundle / 'approved-normal-write-profiles.json'
            with self.assertRaises(FileNotFoundError):
                prepare.materialize_publisher_policy(bundle, policy)
            self.assertFalse(destination.exists())
            policy.write_bytes(raw + b' ')
            with self.assertRaisesRegex(ValueError, 'policy bytes differ'):
                prepare.materialize_publisher_policy(bundle, policy)
            self.assertFalse(destination.exists())
            policy.write_bytes(raw)
            reference = prepare.materialize_publisher_policy(bundle, policy)
            self.assertEqual(reference, {'path': str(destination), 'sha256': expected})
            self.assertEqual(prepare.read(destination), raw)
            self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
            self.assertEqual(destination.stat().st_nlink, 1)

    def test_lidarr_bridge_accepts_qualified_ready_images_and_refuses_drift(self):
        bridge=load('finite_lidarr_bridge','lidarr-native-source-bridge.py')
        template=json.loads((HERE/'lidarr-copy-source-template.prepared.json').read_bytes())
        declared=template['spec']['template']['spec']['containers'][0]['image']
        self.assertEqual(bridge.IMAGE,pins.IMAGE)
        self.assertEqual(declared,pins.IMAGE)
        native_exec=mock.Mock()
        def guarded_exec(actual,ready):
            bridge.require_helper_images(helper,actual,ready)
            native_exec()
        guarded_exec('docker-pullable://'+declared,declared)
        native_exec.assert_called_once()
        native_exec.reset_mock()
        changed='ghcr.io/thaynes43/book-copy-writer@sha256:'+'0'*64
        for actual,ready in ((changed,declared),(declared,changed)):
            with self.subTest(actual=actual,ready=ready):
                with self.assertRaisesRegex(bridge.Refused,'reviewed image changed'):
                    guarded_exec(actual,ready)
                native_exec.assert_not_called()

    def test_prospective_live_240_host_260_keep_original_start_and_closed_handoff(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);phase='a'*32
            selected=root/'selected.json';selected.write_bytes(prepare.canonical(pins.SELECTED_SCOPE))
            template=json.loads((HERE/'live-baseline-closed-manifest.json').read_bytes())
            for metadata in (template['metadata'],template['spec']['template']['metadata']):metadata['labels'][pins.LABEL]=phase
            manifest=root/'manifest.json';manifest.write_bytes(prepare.canonical(template))
            files={'closed_manifest':manifest,'selected_scope':selected,'helper':HERE/'checkpoint-copy-job.py',
                   'sender':HERE/'deliver-private-inputs.py','receiver':HERE/'receive-private-inputs.py',
                   'native_verifier':HERE/'prepare-native-source-contract.py','collector':HERE/'bound_census_collectors.py',
                   'ack_receiver':HERE/'receive-live-baseline-ack.py'}
            config=dict(output_dir=str(root/'actual'),phase_token=phase,
                        **{key:dict(path=str(path.resolve()),sha256=digest(path)) for key,path in files.items()})
            with mock.patch.object(host.time,'time',return_value=125):run=host.Run(config,100)
            self.assertEqual((run.start,run.end,run.total),(100,340,360))
            with mock.patch.object(host.time,'time',return_value=340):
                with self.assertRaises(host.Refused):run.check()
                run.check(cleanup=True);self.assertEqual(run.remaining(260),20)
            with mock.patch.object(host.time,'time',return_value=360):
                with self.assertRaises(host.Refused):run.check(cleanup=True)
        result=subprocess.run([sys.executable,'-B',str(HERE/'run-live-and-copy.py'),
            '--live-launcher','/unopened','--live-launcher-sha256','0'*64,'--contract','/unopened',
            '--contract-sha256','0'*64],capture_output=True,check=True)
        self.assertEqual(json.loads(result.stdout),dict(prepared_only=True,production_actions=0))

    def test_source_cli_accepts_original_170_abort_and_refuses_later_epoch(self):
        at=1791600000
        class FixedDatetime(datetime.datetime):
            @classmethod
            def now(cls,tz=None):return cls.fromtimestamp(at,tz)
        for seconds in (170,170.000001):
            with self.subTest(seconds=seconds),tempfile.TemporaryDirectory() as directory, \
                 mock.patch.object(helper.dt,'datetime',FixedDatetime),contextlib.redirect_stdout(io.StringIO()):
                root=Path(directory);ledger=root/'phase.json';prefix=['--phase-state',str(ledger),'--restore-pr','1']
                helper.main(prefix+['init'])
                for name in prepare.TEMPLATES:
                    if name=='live-baseline-closed-manifest.json':continue
                    template=HERE/name;initial=root/name
                    helper.main(prefix+['register','--manifest',str(template),'--source-sha256',digest(template),
                        '--output',str(initial)]+(['--writer'] if name=='copy-writer-source-template.prepared.json' else []))
                helper.main(prefix+['start-window'])
                state,_=helper.read_json(ledger)
                row=next(row for row in state['owned_jobs'] if (row['namespace'],row['name'])==helper.SOURCE);env=root/'env.json'
                fence=dict(schema=1,phase_token=state['phase_token'],first_service_stop_observed_at=state['window_started_at'],
                           service_fence_checked_at=state['window_started_at'],publisher_scope_sha256='a'*64)
                helper.save(env,dict(COPY_SOURCE_PHASE_READY='1',COPY_SOURCE_DEADLINE_EPOCH=f'{at+seconds:.6f}',COPY_SOURCE_FENCE_JSON=json.dumps(fence)))
                output=root/'ready.json';argv=prefix+['bind','--namespace',helper.SOURCE[0],'--name',helper.SOURCE[1],
                    '--initial-manifest-sha256',row['initial_manifest_sha256'],'--env-file',str(env),'--output',str(output)]
                with mock.patch.object(helper,'lookup_job',return_value=None) as native:
                    if seconds>170:
                        with self.assertRaisesRegex(helper.Refused,'phase abort clock'):helper.main(argv)
                        self.assertFalse(output.exists());native.assert_not_called()
                    else:
                        helper.main(argv);self.assertTrue(output.exists());native.assert_called_once()
                        actual,_=helper.read_json(ledger);self.assertEqual(actual['window_started_at'],state['window_started_at'])

    def test_noncanonical_prelive_config_refuses_before_capture_or_exec(self):
        handoff=load('finite_handoff','run-live-and-copy.py')
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);phase='a'*32
            def artifact(name,value):
                path=root/name;raw=json.dumps(value,separators=(',',':')).encode();path.write_bytes(raw);path.chmod(0o600)
                return dict(path=str(path),sha256=hashlib.sha256(raw).hexdigest())
            state=artifact('phase',dict(phase_token=phase,complete=False,owned_jobs=[dict(uid=None)]))
            live=artifact('live',dict(phase_token='b'*32,output_dir=str(root/'live-output')))
            config=artifact('config',dict(copy_phase_state=state['path'],cached_source_receipt=dict(path='/private',sha256='c'*64),
                max_service_absence_seconds=300,restore_reserve_seconds=130,arm_deadline_seconds=1800,
                selection_approval=dict(sha256=handoff.SELECTION),watchdog_state=str(root/'watch'),
                live_byte_baseline=dict(path=str(root/'live-output/live-byte-baseline.json'),sha256=None)))
            supervisor=root/'supervisor.py';supervisor.write_bytes(b'# inert pinned fixture\n');supervisor.chmod(0o600)
            contract=artifact('handoff',dict(schema=1,phase_token=phase,phase_state=state,live_contract=live,prelive_config=config,
                supervisor=dict(path=str(supervisor),sha256=digest(supervisor)),host_tools=artifact('tools',{})))
            argv=['handoff','--live-launcher',str(HERE/'run-live-byte-baseline.py'),
                '--live-launcher-sha256',digest(HERE/'run-live-byte-baseline.py'),'--contract',contract['path'],
                '--contract-sha256',contract['sha256'],'--root-authorization',handoff.GO]
            with mock.patch.object(handoff.sys,'argv',argv),mock.patch.object(handoff.subprocess,'run') as capture, \
                 mock.patch.object(handoff.os,'execv') as writer:
                with self.assertRaisesRegex(RuntimeError,'preapproved_config_changed'):handoff.main()
                capture.assert_not_called();writer.assert_not_called()
            self.assertFalse((root/'supervisor-config.actual.json').exists())
            self.assertFalse((root/'live-output').exists())

    def test_complete_supervisor_validation_refuses_before_live_and_current_closure_admits(self):
        handoff=load('finite_complete_handoff','run-live-and-copy.py')
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);phase='a'*32
            def raw_artifact(path,raw):
                path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(raw);path.chmod(0o600)
                return dict(path=str(path),sha256=digest(path))
            def artifact(name,value):
                return raw_artifact(root/name,(json.dumps(value,sort_keys=True,indent=2)+'\n').encode())
            refs={key:artifact(key,dict(version='current',scope=key)) for key in
                  ('manifest_contract','hold_receipt','selection_approval','census_holds','cached_source_receipt')}
            state=artifact('phase',dict(phase_token=phase,complete=False,owned_jobs=[dict(uid=None)]))
            live=artifact('live',dict(phase_token='b'*32,output_dir=str(root/'live-output')))
            value=dict(refs,repo_dir=str(root),restore_pr='1',restore_head='c'*40,
                watchdog_state=str(root/'watch'),watchdog_stop=str(root/'watch.stop'),evidence_dir=str(root/'evidence'),
                copy_phase_state=state['path'],readonly_capture_jobs=[],copy_job={},arm_deadline_seconds=1800,
                max_service_absence_seconds=300,restore_reserve_seconds=130,publisher_scope_sha256='d'*64,
                publisher_scope_hook={},cached_source_activation=str(root/'activation'),ll_sql_sha256='e'*64,
                live_byte_baseline=dict(path=str(root/'live-output/live-byte-baseline.json'),sha256=None))
            for key in ('copy_checkpoint_helper','publisher_guard','publisher_config','assembly_script','delivery_script','outcome_script'):
                entry=raw_artifact(root/(key+'.fixture'),('finite '+key+'\n').encode())
                value[key]=entry['path'];value[key+'_sha256']=entry['sha256']
            value['kavita_exporters_dir']=str(root/'exporters')
            value['kavita_exporter_sha256']={name:raw_artifact(root/'exporters'/name,b'finite exporter\n')['sha256']
                for name in ('reading-state-readonly.py','kavita-dependencies-readonly.py','kavita-locks-readonly.py')}
            value['source_private_input']={key:raw_artifact(root/'inputs'/name,(HERE/name).read_bytes()) for key,name in
                {'sender':'deliver-private-inputs.py','receiver':'receive-private-inputs.py',
                 'native_verifier':'prepare-native-source-contract.py','collector':'bound_census_collectors.py'}.items()}
            supervisor=raw_artifact(root/'supervisor.py',(HERE.parent/'copy-window/copy-phase-supervisor.py').read_bytes())
            for name in ('window_contract.py','cached_source.py'):
                raw_artifact(root/name,(HERE.parent/'copy-window'/name).read_bytes())
            tool_dir=root/'tools';tool_dir.mkdir()
            tools={}
            for name in handoff.HOST_TOOLS:
                path=tool_dir/name;path.write_bytes(b'finite executable\n');path.chmod(0o700)
                tools[name]=dict(path=str(path),resolved_path=str(path),sha256=digest(path))
            tool_value=dict(schema=1,PATH=str(tool_dir),executables=tools)
            contract_value=dict(schema=1,phase_token=phase,phase_state=state,live_contract=live,supervisor=supervisor,
                host_tools=artifact('tools-contract',tool_value))
            argv=['handoff','--live-launcher',str(HERE/'run-live-byte-baseline.py'),
                '--live-launcher-sha256',digest(HERE/'run-live-byte-baseline.py'),
                '--contract',str(root/'handoff'),'--contract-sha256','0'*64,'--root-authorization',handoff.GO]
            cases={
                'static':('artifact_changed',lambda c:c['manifest_contract'].update(sha256='0'*64)),
                'sender':('private-input reviewed source pin differs',lambda c:c['source_private_input']['sender'].update(sha256='8d3cb8b3242a14ba5a07a25dca14d16220bf86be85d95cb18a1b3eeae7fd8c81')),
            }
            with mock.patch.object(handoff,'SELECTION',refs['selection_approval']['sha256']), \
                 mock.patch.object(handoff,'HOST_PATH',str(tool_dir)), \
                 mock.patch.object(handoff.shutil,'which',side_effect=lambda name,path:
                     str(tool_dir/name) if path==str(tool_dir) and (tool_dir/name).is_file() else None), \
                 mock.patch.dict(sys.modules,{'yaml':types.ModuleType('yaml')}), \
                 mock.patch.object(handoff.sys,'argv',argv), \
                 mock.patch.object(handoff.subprocess,'run',side_effect=RuntimeError('finite_live_boundary')) as capture, \
                 mock.patch.object(handoff.os,'execv') as writer:
                for name,(message,mutate) in cases.items():
                    with self.subTest(name=name):
                        current=copy.deepcopy(value);mutate(current)
                        contract_value['prelive_config']=artifact('config',current)
                        contract=artifact('handoff',contract_value);argv[argv.index('--contract-sha256')+1]=contract['sha256']
                        with self.assertRaisesRegex(RuntimeError,message):handoff.main()
                        capture.assert_not_called();writer.assert_not_called()
                contract_value['prelive_config']=artifact('config',value)
                contract=artifact('handoff',contract_value);argv[argv.index('--contract-sha256')+1]=contract['sha256']
                # A missing required command and a stale digest both stop before LIVE.
                hw=tool_dir/'hw-ssh';hw.unlink()
                with self.assertRaisesRegex(RuntimeError,'required_host_tool_resolution_differs'):handoff.main()
                capture.assert_not_called();writer.assert_not_called()
                hw.write_bytes(b'changed executable\n');hw.chmod(0o700)
                with self.assertRaisesRegex(RuntimeError,'artifact_changed'):handoff.main()
                capture.assert_not_called();writer.assert_not_called()
                hw.write_bytes(b'finite executable\n')
                # An already-created baseline cannot use the sole future-artifact exception.
                baseline=Path(value['live_byte_baseline']['path']);baseline.parent.mkdir();baseline.write_bytes(b'early')
                with self.assertRaisesRegex(RuntimeError,'only the absent unbound future LIVE baseline'):handoff.main()
                capture.assert_not_called();writer.assert_not_called();baseline.unlink();baseline.parent.rmdir()
                with self.assertRaisesRegex(RuntimeError,'finite_live_boundary'):handoff.main()
                capture.assert_called_once();writer.assert_not_called()
                self.assertEqual(capture.call_args.kwargs['env']['PATH'],str(tool_dir))
            self.assertFalse((root/'supervisor-config.actual.json').exists())
            self.assertFalse((root/'live-output').exists())

    def test_identity_import_supports_shallow_ci_mount_and_private_module_bundle(self):
        source = (HERE / 'pipeline_pins.py').read_bytes()
        scope = {'__file__': '/writer-tests/native-pipeline/pipeline_pins.py'}
        exec(compile(source, scope['__file__'], 'exec'), scope)
        self.assertEqual(scope['HERE'], Path('/writer-tests/native-pipeline'))
        self.assertEqual(scope['REPO'], Path('/'))
        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory) / 'runtime-modules'; bundle.mkdir()
            (bundle / 'epub_copies.py').write_text('private pin-checked fixture')
            with mock.patch.object(pins, 'HERE', Path(directory)):
                self.assertEqual(pins.module_source('epub_copies.py'), bundle / 'epub_copies.py')

    def test_complete_current_runtime_and_scope_source_pins(self):
        qualification.refuse_rewritten_frozen_contract()
        try:
            paths, image_ref = qualification.resolve_frozen_paths()
        except qualification.FrozenRuntimeDependency as error:
            if Path('/copy-writer').is_dir() or os.environ.get('FROZEN_RUNTIME_DIR') or Path('/frozen-runtime').is_dir():
                raise
            self.assertIn('no candidate fallback', str(error))
            self.assertIn(qualification.FROZEN_IMAGE, str(error))
        else:
            qualification.qualify_frozen_runtime(paths, image_ref)
        self.assertEqual(digest(HERE / 'bound_census_collectors.py'), pins.COLLECTOR_SHA256)
        self.assertEqual(digest(HERE / 'capture-live-byte-baseline.py'), pins.LIVE_ENTRY_SHA256)
        self.assertEqual(hashlib.sha256(prepare.canonical(pins.SELECTED_SCOPE)).hexdigest(), pins.SELECTED_SCOPE_SHA256)
        self.assertEqual(len(pins.SELECTED_SCOPE), 3)

    def test_exact_bootstrap_payload_closure_and_runtime_shadow_refusal(self):
        for name, entry, gate, expected_files in [
                ('live-baseline-closed-manifest.json', 'capture-live-byte-baseline.py', 'COPY_BASELINE_PHASE_READY',
                 ('bound_census_collectors.py', 'capture-live-byte-baseline.py')),
                ('pg-nfs-readonly-source-template.prepared.json', 'capture-source-stat-census.py', 'COPY_SOURCE_PHASE_READY',
                 ('bound_census_collectors.py', 'source_health.py', 'capture-source-stat-census.py', 'outcome_mailbox.py', 'verify-copy-outcome-readonly.py'))]:
            command = json.loads((HERE / name).read_bytes())['spec']['template']['spec']['containers'][0]['command'][-1]
            encoded = assignments_from_source(command)
            self.assertEqual(set(encoded['files']), set(expected_files))
            files = {key: base64.b64decode(value, validate=True) for key, value in encoded['files'].items()}
            for key, raw in files.items():
                self.assertEqual(raw, (HERE / key).read_bytes())
                self.assertEqual(hashlib.sha256(raw).hexdigest(), encoded['hashes'][key])
            self.assertEqual(command, bootstrap_payload.program(files, entry, gate))
        with tempfile.TemporaryDirectory() as directory:
            runtime, payload = Path(directory) / 'runtime', Path(directory) / 'payload'
            runtime.mkdir(); payload.mkdir()
            (runtime / 'epub_copies.py').write_text('runtime=True')
            (payload / 'epub_copies.py').write_text('runtime=False')
            (payload / 'bound_census_collectors.py').write_text('candidate=True')
            roots = [str(runtime), str(payload)]
            self.assertEqual(importlib.machinery.PathFinder.find_spec('epub_copies', roots).origin, str(runtime / 'epub_copies.py'))
            self.assertEqual(importlib.machinery.PathFinder.find_spec('bound_census_collectors', roots).origin, str(payload / 'bound_census_collectors.py'))
            (runtime / 'bound_census_collectors.py').write_text('candidate=False')
            self.assertNotEqual(importlib.machinery.PathFinder.find_spec('bound_census_collectors', roots).origin, str(payload / 'bound_census_collectors.py'))

    def test_all_closed_role_templates_and_frozen_whole_template_pins(self):
        for name in prepare.TEMPLATES:
            value = json.loads((HERE / name).read_bytes())
            container = value['spec']['template']['spec']['containers'][0]
            env = {row['name']: row for row in container['env']}
            self.assertFalse(value['spec']['template']['spec']['automountServiceAccountToken'])
            self.assertTrue(container['securityContext']['readOnlyRootFilesystem'])
            if name == 'live-baseline-closed-manifest.json':
                self.assertEqual(value['spec']['activeDeadlineSeconds'], 240)
                self.assertEqual(container['resources']['limits'], {'cpu': '1', 'memory': '512Mi'})
                self.assertEqual(env['COPY_BASELINE_PHASE_READY']['value'], '0')
            else:
                gate, _, _ = helper.profile(value)
                self.assertEqual(env[gate]['value'], helper.PROFILES[gate][0])
        for _, (name, expected) in helper.FROZEN_TEMPLATES.items():
            self.assertEqual(digest(HERE / name), expected)
        value = json.loads((HERE / 'pg-nfs-readonly-source-template.prepared.json').read_bytes())
        value['spec']['template']['spec']['containers'][0]['securityContext']['readOnlyRootFilesystem'] = False
        with self.assertRaises(helper.Refused): helper.profile(value)

    def test_all_caller_pins_match_new_siblings_without_old_module_restamp(self):
        sender = assignments(HERE / 'deliver-private-inputs.py')
        delivery = assignments(HERE / 'deliver-main-copy-proofs.py')
        receiver = assignments(HERE / 'receive-private-inputs.py')
        self.assertEqual(sender['IMAGE'], helper.COPY_IMAGE)
        self.assertEqual(sender['HELPER_SHA'], digest(HERE / 'checkpoint-copy-job.py'))
        self.assertEqual(sender['COLLECTOR_SHA'], pins.COLLECTOR_SHA256)
        self.assertEqual(delivery['HELPER_SHA'], sender['HELPER_SHA'])
        self.assertEqual(delivery['BRIDGE_SHA'], digest(HERE / 'check-main-source-identity.py'))
        self.assertEqual(receiver['MODULES'], {k: pins.MODULES[k] for k in ('epub_copies.py', 'epub_metadata.py')})
        self.assertEqual(host.MODULES, receiver['MODULES'])
        self.assertEqual(host.PINS['sender'], digest(HERE / 'deliver-private-inputs.py'))
        self.assertEqual(host.PINS['receiver'], digest(HERE / 'receive-private-inputs.py'))
        self.assertEqual(helper.CAPTURE_IMAGE, pins.APP_IMAGE)
        self.assertEqual(helper.SOURCE, pins.JOBS['source']); self.assertEqual(helper.MAIN, pins.JOBS['main'])
        self.assertEqual(assignments(HERE / 'assemble-copy-proofs.py')['BOUND_MODULE_PINS'],
                         {k: pins.MODULES[k] for k in ('bound_census.py', 'epub_copies.py', 'epub_metadata.py')})
        self.assertEqual(assignments(HERE / 'verify-copy-outcome-readonly.py')['PINS'],
                         {k: pins.MODULES[k] for k in ('epub_copies.py', 'epub_metadata.py', 'bound_census.py')})

    def test_unchanged_native_verifier_ack_and_proof_sender(self):
        for name, sha in [('prepare-native-source-contract.py', '67f40c064babee41cc7faba1b7b9541a0ffe65d4d0f137507248fdf5c9e8108f'),
                          ('receive-live-baseline-ack.py', 'de30ca5463b6564146f4fe71c79a6502487941ccfc09d7967054abeceff421f3'),
                          ('proof_sender.py', '30ca6db3c0b82257d7196706794f6e107945fb17d36cb7f44cfd7d9ece9cadf4')]:
            self.assertEqual(digest(HERE / name), sha)

    def test_complete_job_requires_actual_original_main_pod_zero_exit(self):
        ready = json.loads((HERE / 'copy-writer-source-template.prepared.json').read_bytes())
        ns, name = helper.MAIN
        job_uid, pod_uid = '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'
        phase = 'a' * 32
        for meta in (ready['metadata'], ready['spec']['template']['metadata']):
            meta.setdefault('labels', {})[helper.LABEL] = phase
        row = {'ready_manifest': ready, 'uid': job_uid, 'namespace': ns, 'name': name, 'phase_token': phase}
        job = copy.deepcopy(ready)
        job['metadata']['uid'] = job_uid
        generated = {'batch.kubernetes.io/controller-uid': job_uid, 'controller-uid': job_uid,
                     'batch.kubernetes.io/job-name': name, 'job-name': name}
        job['spec']['template']['metadata']['labels'].update(generated)
        job['spec']['selector'] = {'matchLabels': {'batch.kubernetes.io/controller-uid': job_uid}}
        job['status'] = {'active': 0, 'conditions': [{'type': 'Complete', 'status': 'True'}]}
        pod = {'metadata': {'namespace': ns, 'name': 'synthetic-main-pod', 'uid': pod_uid,
                            'labels': {helper.LABEL: phase, **generated}, 'annotations': {'k8tz.io/inject': 'false'},
                            'ownerReferences': [{'apiVersion': 'batch/v1', 'kind': 'Job', 'name': name,
                                                 'uid': job_uid, 'controller': True}]},
               'spec': copy.deepcopy(job['spec']['template']['spec']),
               'status': {'phase': 'Running', 'containerStatuses': [{
                   'name': ready['spec']['template']['spec']['containers'][0]['name'], 'restartCount': 0,
                   'imageID': pins.IMAGE, 'state': {'running': {}}}]}}
        pod['spec']['nodeName'] = 'talosw01'
        self.assertTrue(helper.declared_matches(ready, job))
        helper.verify_owned_pod(row, job, pod, pod_uid)
        with self.assertRaises(helper.Refused): helper.verify_owned_pod(row, job, pod, pod_uid, True)
        pod['status']['phase'] = 'Succeeded'
        pod['status']['containerStatuses'][0]['state'] = {'terminated': {'exitCode': 0, 'reason': 'Completed'}}
        helper.verify_owned_pod(row, job, pod, pod_uid, True)
        for field, value in [('exitCode', 1), ('reason', 'Error')]:
            altered = copy.deepcopy(pod); altered['status']['containerStatuses'][0]['state']['terminated'][field] = value
            with self.subTest(field=field), self.assertRaises(helper.Refused):
                helper.verify_owned_pod(row, job, altered, pod_uid, True)
        for status in ({'active': 1, 'conditions': [{'type': 'Complete', 'status': 'True'}]},
                       {'active': 0, 'failed': 1, 'conditions': [{'type': 'Complete', 'status': 'True'}]},
                       {'active': 0, 'conditions': []},
                       {'active': 0, 'conditions': [{'type': 'Complete', 'status': 'True'}, {'type': 'Failed', 'status': 'True'}]}):
            altered = copy.deepcopy(job); altered['status'] = status
            with self.subTest(status=status), self.assertRaises(helper.Refused):
                helper.verify_owned_pod(row, altered, pod, pod_uid, True)

    def test_bootstrap_closed_guard_no_payload_import_or_full_pipe_wait(self):
        command = bootstrap_payload.program({'fixture.py': b'raise RuntimeError("must not execute")'}, 'fixture.py', 'COPY_SOURCE_PHASE_READY')
        # The child fills its own pipe before executing the exact closed guard.
        prefix = 'import os,sys\nfd=sys.stdout.fileno();os.set_blocking(fd,False)\nfor _ in range(257):\n try:os.write(fd,b"x"*4096)\n except BlockingIOError:break\nelse:os._exit(3)\nos.set_blocking(fd,True)\n'
        # This is a finite bounded pipe fill, never a CPU/load loop.
        child = subprocess.Popen([sys.executable, '-B', '-c', prefix + command], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 env={k: v for k, v in os.environ.items() if k != 'COPY_SOURCE_PHASE_READY'})
        try:
            self.assertEqual(child.wait(timeout=2), 2)
            self.assertEqual(child.stderr.read(), b'')
        finally:
            if child.poll() is None: child.kill(); child.wait(timeout=1)
            child.stdout.close(); child.stderr.close()

    def test_preparation_signature_mismatch_refuses_before_package_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory); receipt = directory / 'receipt'; proof = directory / 'proof'
            receipt.write_text('synthetic fixture'); proof.write_text('{}')
            with self.assertRaisesRegex(ValueError, 'signature receipt'):
                prepare.materialize(directory / 'package', receipt, proof)
            self.assertFalse((directory / 'package').exists())

    def test_children_claim_no_pg_or_held_fence_authority_and_outcome_is_owner_only(self):
        tree = ast.parse((HERE / 'exchange-source-outcome.py').read_bytes())
        imports = [node.module for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)]
        imports += [alias.name for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names]
        self.assertNotIn('psycopg', imports); self.assertNotIn('book_copy_writer', imports); self.assertNotIn('epub_copies', imports)
        self.assertIn('before MAIN transaction admission', (HERE / 'check-main-source-identity.py').read_text())
        result = subprocess.run([sys.executable, '-B', str(HERE / 'verify-copy-outcome-readonly.py')],
                                env={**os.environ, 'PYTHONPATH': os.environ.get('COPY_TEST_MODULES', str(pins.module_source('epub_copies.py').parent)) + os.pathsep + str(HERE.parent)},
                                capture_output=True, timeout=2)
        self.assertEqual(result.returncode, 2); self.assertEqual(result.stdout, b'')



    def _candidate_trees(self, directory, image_replacements=None, omit=()):
        source = Path(directory) / 'source'
        image = Path(directory) / 'image'
        paths = {}
        for name in qualification.MODULE_NAMES:
            if name == 'requirements.txt':
                payload = b'typing-extensions==4.15.0; python_version < "3.13" --hash=sha256:' + (b'ab' * 32) + b'\n'
            else:
                payload = b'same-candidate:' + name.encode() + b'\n'
            source.mkdir(parents=True, exist_ok=True)
            image.mkdir(parents=True, exist_ok=True)
            source_path = source / name
            source_path.write_bytes(payload)
            paths[name] = source_path
            if name not in omit:
                (image / name).write_bytes((image_replacements or {}).get(name, payload))
        return paths, image

    def _qualify(self, paths, image, **overrides):
        values = {
            'source_paths': paths,
            'image_root': image,
            'source_sha': 'a' * 40,
            'reviewed_source_sha': 'a' * 40,
            'local_image_id': 'sha256:' + ('1' * 64),
            'archive_sha256': '2' * 64,
            'registry_digest': None,
            'signature_sha256': None,
            'measure_interpreter': False,
        }
        values.update(overrides)
        if 'reviewed_roots' not in overrides:
            values['reviewed_roots'] = [Path(next(iter(paths.values()))).parent]
        return qualification.qualify_candidate(**values)

    def test_candidate_matches_reviewed_source_and_records_distinct_identity(self):
        inside = Path('/copy-writer').is_dir()
        if inside:
            source_paths = {name: qualification.reviewed_source_path(name) for name in qualification.MODULE_NAMES}
            manifest = qualification.qualify_candidate(
                source_paths, Path('/copy-writer'), os.environ['CANDIDATE_SOURCE_SHA'],
                os.environ['CANDIDATE_LOCAL_IMAGE_ID'], os.environ['CANDIDATE_ARCHIVE_SHA256'],
                os.environ.get('CANDIDATE_REGISTRY_DIGEST') or None,
                os.environ.get('CANDIDATE_SIGNATURE_SHA256') or None,
                reviewed_source_sha=os.environ['CANDIDATE_EVENT_SHA'], measure_interpreter=True)
            self.assertEqual(manifest['source_sha'], os.environ['CANDIDATE_SOURCE_SHA'])
            self.assertEqual(manifest['source_sha'], os.environ['CANDIDATE_EVENT_SHA'])
            pr_head = os.environ.get('CANDIDATE_PR_HEAD_SHA') or ''
            if pr_head:
                self.assertRegex(pr_head, '^[0-9a-f]{40}$')
                self.assertNotEqual(pr_head, manifest['source_sha'])
            self.assertRegex(os.environ['FROZEN_LOCAL_IMAGE_ID'], '^sha256:[0-9a-f]{64}$')
            report = manifest['distribution_measurement']
            pinned = qualification.pinned_interpreter((HERE.parent / 'Dockerfile').read_text())
            self.assertTrue(report['interpreter'].startswith(pinned))
            installed = {item['name'].lower().replace('_', '-'): item['version'] for item in report['installed']}
            requirements = qualification.reviewed_source_path('requirements.txt').read_text()
            for name, spec in qualification.required_distributions(requirements).items():
                selected = qualification.evaluate_python_version_marker(spec['marker'], report['interpreter']) if spec['marker'] else True
                if selected:
                    self.assertEqual(installed.get(name), spec['version'])
                else:
                    self.assertNotIn(name, installed)
        else:
            with tempfile.TemporaryDirectory() as directory:
                paths, image = self._candidate_trees(directory)
                manifest = self._qualify(paths, image)
        self.assertEqual(manifest['kind'], 'candidate-qualification')
        self.assertFalse(manifest['admitted_runtime'])
        self.assertIsNone(manifest['registry_digest'])
        self.assertIsNone(manifest['signature_sha256'])
        self.assertNotEqual(manifest['local_image_id'][7:], manifest['archive_sha256'])
        self.assertFalse(manifest['marker']['marker_is_binary_proof'])
        self.assertTrue(manifest['marker']['selects']['3.12'])
        self.assertFalse(manifest['marker']['selects']['3.13'])
        self.assertFalse(manifest['marker']['selects']['3.14'])
        self.assertFalse(manifest['marker']['selects']['3.14.2'])

    def test_candidate_negatives_cover_bytes_identity_and_promotion(self):
        with tempfile.TemporaryDirectory() as directory:
            paths, image = self._candidate_trees(directory, {'book_copy_writer.py': b'changed-module\n'})
            with self.assertRaisesRegex(qualification.QualificationRefused, 'book_copy_writer.py'):
                self._qualify(paths, image)
            paths, image = self._candidate_trees(str(Path(directory) / 'missing'), omit=('proof_transport.py',))
            with self.assertRaisesRegex(qualification.QualificationRefused, 'missing module proof_transport.py'):
                self._qualify(paths, image)
            paths, image = self._candidate_trees(str(Path(directory) / 'req'), {'requirements.txt': b'requirements-differ\n'})
            with self.assertRaisesRegex(qualification.QualificationRefused, 'requirements.txt'):
                self._qualify(paths, image)
            paths, image = self._candidate_trees(str(Path(directory) / 'sha'))
            with self.assertRaisesRegex(qualification.QualificationRefused, 'source SHA'):
                self._qualify(paths, image, source_sha='abc', reviewed_source_sha='abc')
            with self.assertRaisesRegex(qualification.QualificationRefused, 'reviewed checkout'):
                self._qualify(paths, image, source_sha='a' * 40, reviewed_source_sha='b' * 40)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'fake promotion proof: signature'):
                self._qualify(paths, image, signature_sha256=qualification.FROZEN_SIGNATURE)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'fake promotion proof: registry digest'):
                self._qualify(paths, image, registry_digest=qualification.FROZEN_IMAGE.split('@', 1)[1])
            with self.assertRaisesRegex(qualification.QualificationRefused, 'archive SHA256 must stay distinct'):
                self._qualify(paths, image, local_image_id='sha256:' + ('3' * 64), archive_sha256='3' * 64)
            manifest = self._qualify(paths, image)
            reported = json.loads(json.dumps(manifest))
            reported['modules']['epub_copies.py']['image_sha256'] = 'c' * 64
            roots = [next(iter(paths.values())).parent]
            with self.assertRaisesRegex(qualification.QualificationRefused, 'independently measured'):
                qualification.verify_reported_manifest(reported, paths, image, reviewed_roots=roots)
            manifest['admitted_runtime'] = True
            with self.assertRaisesRegex(qualification.QualificationRefused, 'mixed candidate/frozen manifest'):
                qualification.refuse_mixed_manifest(manifest)
            (image / 'requirements.txt').write_bytes(b'tampered-after-report\n')
            with self.assertRaisesRegex(qualification.QualificationRefused, 'does not match image'):
                qualification.verify_reported_manifest(manifest, paths, image, reviewed_roots=roots)

    def test_candidate_does_not_import_frozen_module_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            paths, image = self._candidate_trees(directory)
            with mock.patch.dict(pins.MODULES, {name: '0' * 64 for name in qualification.MODULE_NAMES}):
                manifest = self._qualify(paths, image)
            self.assertNotEqual(manifest['modules']['requirements.txt']['source_sha256'], '0' * 64)
            self.assertNotEqual(manifest['modules']['requirements.txt']['source_sha256'], qualification.FROZEN_MODULES['requirements.txt'])

    def test_frozen_runtime_rejects_tag_wrong_digest_and_candidate_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = {}
            for name in qualification.MODULE_NAMES:
                # The negative fixtures do not need preimages of the frozen hashes.
                module_path = root / name
                module_path.write_bytes(b'not-the-frozen-artifact:' + name.encode())
                paths[name] = module_path
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'mutable tag'):
                qualification.qualify_frozen_runtime(paths, 'ghcr.io/thaynes43/book-copy-writer:validation')
            wrong = 'ghcr.io/thaynes43/book-copy-writer@sha256:' + ('ab' * 32)
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'wrong immutable frozen image'):
                qualification.qualify_frozen_runtime(paths, wrong)
            missing = dict(paths)
            missing['requirements.txt'] = root / 'no-such-requirements.txt'
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'missing requirements.txt'):
                qualification.qualify_frozen_runtime(missing, qualification.FROZEN_IMAGE)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'does not match contract'):
                qualification.qualify_frozen_runtime(paths, qualification.FROZEN_IMAGE)
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'no candidate fallback'):
                qualification.resolve_frozen_paths(environ={}, candidate_present=True)
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'is not mounted'):
                qualification.resolve_frozen_paths(environ={}, candidate_present=False)
            with mock.patch.dict(pins.MODULES, {'requirements.txt': '0' * 64}):
                with self.assertRaisesRegex(qualification.QualificationRefused, 'frozen module pins were rewritten'):
                    qualification.refuse_rewritten_frozen_contract()

    def test_pulled_frozen_image_id_is_bound_by_the_manifest_on_both_image_stores(self):
        config = 'sha256:' + ('c' * 64)
        manifest = json.dumps({'schemaVersion': 2, 'config': {'digest': config}}).encode()

        def ref_for(content):
            return 'ghcr.io/thaynes43/book-copy-writer@sha256:' + hashlib.sha256(content).hexdigest()

        ref = ref_for(manifest)
        with mock.patch.object(qualification, 'FROZEN_IMAGE', ref), mock.patch.object(pins, 'IMAGE', ref):
            pulled = lambda image_id, digests=(ref,), content=manifest: qualification.assert_pulled_frozen(
                ref, list(digests), image_id, content)
            # The classic store reports the config digest, the containerd store the manifest digest.
            self.assertEqual(pulled(config), config)
            self.assertEqual(pulled(ref.split('@', 1)[1]), config)
            for image_id in ('sha256:' + ('d' * 64), config[7:], '', None):
                with self.assertRaisesRegex(qualification.QualificationRefused, 'neither the frozen config'):
                    pulled(image_id)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'do not hash to the frozen'):
                pulled(config, content=manifest + b'\n')
            with self.assertRaisesRegex(qualification.FrozenRuntimeDependency, 'did not report immutable digest'):
                pulled(config, digests=())
        for config_value in ({}, {'digest': 'sha256:short'}, None):
            content = json.dumps({'config': config_value}).encode()
            ref = ref_for(content)
            with mock.patch.object(qualification, 'FROZEN_IMAGE', ref), mock.patch.object(pins, 'IMAGE', ref):
                with self.assertRaisesRegex(qualification.QualificationRefused, 'names no sha256 image config'):
                    qualification.assert_pulled_frozen(ref, [ref], config, content)

    def test_marker_behavior_and_host_is_not_image_proof(self):
        text = qualification.reviewed_source_path('requirements.txt').read_text()
        table = qualification.marker_table(text)
        self.assertEqual(table['marker'], 'python_version < "3.13"')
        self.assertEqual(table['selects'], {'3.12': True, '3.13': False, '3.14': False, '3.14.2': False})
        self.assertFalse(table['marker_is_binary_proof'])
        sample = 'psycopg==9.9.9\npsycopg-binary==8.8.8 --hash=sha256:aa\ntyping-extensions==1.2.3; python_version < "3.13"\n'
        parsed = qualification.required_distributions(sample)
        self.assertEqual(parsed['psycopg'], {'version': '9.9.9', 'marker': None})
        self.assertEqual(parsed['psycopg-binary']['version'], '8.8.8')
        self.assertEqual(parsed['typing-extensions']['marker'], 'python_version < "3.13"')
        self.assertEqual(qualification.pinned_interpreter('FROM python:3.11-slim@sha256:abc\n'), '3.11')
        inside = Path('/copy-writer').is_dir()
        report = qualification.distribution_report(inside)
        self.assertFalse(report['marker_is_binary_proof'])
        if inside:
            self.assertTrue(report['measured_in_image'])
            pinned = qualification.pinned_interpreter((HERE.parent / 'Dockerfile').read_text())
            self.assertTrue(report['interpreter'].startswith(pinned))
            installed = {item['name'].lower().replace('_', '-'): item['version'] for item in report['installed']}
            for name, spec in qualification.required_distributions(text).items():
                selected = qualification.evaluate_python_version_marker(spec['marker'], report['interpreter']) if spec['marker'] else True
                if selected:
                    self.assertEqual(installed.get(name), spec['version'])
                else:
                    self.assertNotIn(name, installed)
            self.assertEqual(report['marker_selects_typing_extensions'], qualification.evaluate_python_version_marker(table['marker'], report['interpreter']))
        else:
            self.assertFalse(report['measured_in_image'])
            self.assertIsNone(report['interpreter'])
            self.assertIsNone(report['installed'])

    def test_both_qualification_paths_gate_main_publication(self):
        workflow = qualification.workflow_path().read_text()
        qualification.assert_publication_gate(workflow)
        with self.assertRaisesRegex(qualification.QualificationRefused, 'does not need validate'):
            qualification.assert_publication_gate(workflow.replace('needs: validate', 'needs: build', 1))
        with self.assertRaisesRegex(qualification.QualificationRefused, 'pull_request_target'):
            qualification.assert_publication_gate(workflow + '\npull_request_target: {}\n')
        with self.assertRaisesRegex(qualification.QualificationRefused, 'rebuilds'):
            qualification.assert_publication_gate(workflow.replace('docker load --input', 'docker build .\ndocker load --input', 1))
        self.assertNotIn('CANDIDATE_REVIEWED_SHA', workflow)
        self.assertIn('check-copy-sources', workflow)
        self.assertIn('check-event-binding', workflow)
        self.assertIn('Verify host git binding without an image', workflow)
        self.assertNotIn('fetch-depth:', workflow)
        self.assertIn('pinned signature receipt is not re-verified in this CI', workflow)
        with self.assertRaisesRegex(qualification.QualificationRefused, 'workflow permissions changed'):
            qualification.assert_publication_gate(workflow.replace('  contents: read\n', '  contents: read\n  packages: write\n', 1))
        with self.assertRaisesRegex(qualification.QualificationRefused, 'validate continue-on-error'):
            qualification.assert_publication_gate(workflow.replace(
                '    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n    continue-on-error: true\n', 1))
        widened = workflow.replace(
            '  publish:\n    name: Publish validated copy writer\n    needs: validate\n    if: ' + qualification.MAIN_ONLY,
            '  publish:\n    name: Publish validated copy writer\n    needs: validate\n    if: always()  # ' + qualification.MAIN_ONLY,
            1)
        with self.assertRaisesRegex(qualification.QualificationRefused, 'not main-only'):
            qualification.assert_publication_gate(widened)
        with self.assertRaisesRegex(qualification.QualificationRefused, 'workflow trigger is not allowed'):
            qualification.assert_publication_gate(workflow.replace(
                '  workflow_dispatch: {}',
                '  workflow_run:\n    workflows: [Book Copy Writer]\n  workflow_dispatch: {}', 1))

    def test_pr3626_logical_lines_join_and_base_head_refuses_same_bytes(self):
        payload = (HERE / 'fixtures' / 'pr3626-requirements-5c1b9888.txt').read_bytes()
        self.assertEqual(hashlib.sha256(payload).hexdigest(),
                         '5c1b98883689d0213c1680766569a2e78b5b85550828894256f07047e2652472')
        self.assertNotEqual(hashlib.sha256(payload).hexdigest(), qualification.FROZEN_MODULES['requirements.txt'])
        self.assertEqual(qualification.FROZEN_MODULES['requirements.txt'],
                         '830451570988c97907965090ff7d83b327681336527f6f06dc92d0c74411becc')
        self.assertTrue(qualification.FROZEN_IMAGE.endswith(
            '628e97b8dbcc83a4d7068484b516b21dde740c4dd130d54f3b030f1ee7a75601'))
        self.assertEqual(qualification.FROZEN_SOURCE, 'daa542a395eb508de6bbeb2a7430e63aa3454b6e')
        self.assertEqual(qualification.FROZEN_SIGNATURE, 'ee882db8feb49ff1510700a415d6635b33850ab0e1f6c76c0825775652818183')
        text = payload.decode()
        table = qualification.marker_table(text)
        self.assertEqual(table['marker'], 'python_version < "3.13"')
        self.assertNotIn('\\', table['marker'])
        self.assertEqual(table['selects'], {'3.12': True, '3.13': False, '3.14': False, '3.14.2': False})
        self.assertFalse(table['marker_is_binary_proof'])
        parsed = qualification.required_distributions(text)
        self.assertEqual(parsed['psycopg'], {'version': '3.3.6', 'marker': None})
        self.assertEqual(parsed['psycopg-binary'], {
            'version': '3.3.6', 'marker': None})
        self.assertEqual(parsed['typing-extensions'], {
            'version': '4.16.0', 'marker': 'python_version < "3.13"'})
        dangling = 'typing-extensions==4.16.0; python_version < "3.13" \\ --hash=sha256:' + ('ab' * 32) + '\n'
        with self.assertRaisesRegex(qualification.QualificationRefused, 'unsupported requirement marker'):
            qualification.marker_table(dangling)
        commented = '# typing-extensions==4.16.0; python_version < "3.13" \\\npsycopg==3.3.6\n'
        with self.assertRaisesRegex(qualification.QualificationRefused, 'typing-extensions requirement is absent'):
            qualification.typing_extensions_marker(commented)
        preserved = '# note \\\ntyping-extensions==4.16.0; python_version < "3.13"\n'
        self.assertEqual(qualification.typing_extensions_marker(preserved), 'python_version < "3.13"')

    @unittest.skipUnless(shutil.which('git'), 'git is not available in this interpreter image')
    def test_base_parser_refuses_pr3626_bytes_when_present(self):
        repo = HERE.parent.parent.parent
        if not (repo / '.git').exists():
            self.skipTest('checkout has no .git; the base object is not available here')
        probe = subprocess.run(
            ['git', '-C', str(repo), 'cat-file', '-e',
             '9435327c2922ae1560fb6b6bcef6e7c745eb7fa1:scripts/book-copy-writer/native-pipeline/candidate_qualification.py'],
            capture_output=True)
        if probe.returncode != 0:
            self.skipTest('base commit object is not in this checkout')
        text = (HERE / 'fixtures' / 'pr3626-requirements-5c1b9888.txt').read_text()
        old = base_parser(repo)
        with self.assertRaisesRegex(old['QualificationRefused'], 'unsupported requirement marker'):
            old['marker_table'](text)
        self.assertIn('\\', old['required_distributions'](text)['typing-extensions']['marker'])

    def test_independent_regular_files_refuse_symlink_and_shared_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            image = Path(directory) / 'image'
            image.mkdir()
            paths = {}
            for name in qualification.MODULE_NAMES:
                source = qualification.reviewed_source_path(name)
                self.assertFalse(Path(source).is_symlink())
                paths[name] = source
                (image / name).write_bytes(Path(source).read_bytes())
            roots = []
            for source in paths.values():
                parent = Path(source).resolve().parent
                if parent not in roots:
                    roots.append(parent)
            manifest = qualification.qualify_candidate(
                paths, image, 'a' * 40, 'sha256:' + ('1' * 64), '2' * 64, reviewed_roots=roots)
            self.assertEqual(manifest['modules']['requirements.txt']['source_sha256'],
                             qualification.sha256_file(paths['requirements.txt']))
            linked = image / 'requirements.txt'
            linked.unlink()
            linked.symlink_to(paths['requirements.txt'])
            with self.assertRaisesRegex(qualification.QualificationRefused, 'symlink'):
                qualification.qualify_candidate(
                    paths, image, 'a' * 40, 'sha256:' + ('1' * 64), '2' * 64, reviewed_roots=roots)
            reviewed = Path(directory) / 'reviewed'
            reviewed.mkdir()
            for name in qualification.MODULE_NAMES:
                (reviewed / name).write_bytes(Path(paths[name]).read_bytes())
            source_link = reviewed / 'epub_copies.py'
            source_link.unlink()
            source_link.symlink_to(image / 'epub_copies.py')
            linked_paths = {name: reviewed / name for name in qualification.MODULE_NAMES}
            with self.assertRaisesRegex(qualification.QualificationRefused, 'symlink'):
                qualification.qualify_candidate(
                    linked_paths, image, 'a' * 40, 'sha256:' + ('1' * 64), '2' * 64, reviewed_roots=[reviewed])
            same = {name: image / name for name in qualification.MODULE_NAMES}
            with self.assertRaisesRegex(qualification.QualificationRefused, 'not independent of image root'):
                qualification.qualify_candidate(
                    same, image, 'a' * 40, 'sha256:' + ('1' * 64), '2' * 64, reviewed_roots=[image])
            nested = reviewed / 'nested-image'
            nested.mkdir()
            for name in qualification.MODULE_NAMES:
                if name == 'epub_copies.py':
                    (nested / name).write_bytes(Path(paths[name]).read_bytes())
                else:
                    (nested / name).write_bytes((reviewed / name).read_bytes())
            with self.assertRaisesRegex(qualification.QualificationRefused, 'not independent of image root'):
                qualification.qualify_candidate(
                    {name: reviewed / name for name in qualification.MODULE_NAMES}, nested,
                    'a' * 40, 'sha256:' + ('1' * 64), '2' * 64, reviewed_roots=[reviewed])
            outside_paths, outside_image = self._candidate_trees(str(Path(directory) / 'outside'))
            with self.assertRaisesRegex(qualification.QualificationRefused, 'outside the declared reviewed roots'):
                qualification.qualify_candidate(
                    outside_paths, outside_image, 'a' * 40, 'sha256:' + ('1' * 64), '2' * 64)

    @unittest.skipUnless(shutil.which('git'), 'git is not available in this interpreter image')
    def test_event_sha_binds_pull_request_head_and_dirty_copy_sources_fail(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            rel = qualification.COPY_SOURCE_PATHS[0]
            git = ['git', '-C', str(repo), '-c', 'user.email=isolated@example.invalid',
                   '-c', 'user.name=isolated', '-c', 'commit.gpgsign=false']
            subprocess.run(['git', '-C', str(repo), 'init', '-b', 'main'], check=True, capture_output=True)
            self._git_commit(git, repo, rel, 'base\n', 'base')
            base = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], text=True).strip()
            qualification.assert_clean_copy_sources(repo, paths=(rel,))
            bound = qualification.bind_checkout_identity(repo, 'push', base)
            self.assertEqual(bound['head_sha'], base)
            self.assertIsNone(bound['pr_head_sha'])
            with self.assertRaisesRegex(qualification.QualificationRefused, 'only meaningful for pull_request'):
                qualification.bind_checkout_identity(repo, 'push', base, pr_head_sha='b' * 40, pr_base_sha='c' * 40)
            subprocess.run(git + ['checkout', '-b', 'feature'], check=True, capture_output=True)
            self._git_commit(git, repo, rel, 'feature\n', 'feature')
            feature = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], text=True).strip()
            subprocess.run(git + ['checkout', 'main'], check=True, capture_output=True)
            subprocess.run(git + ['merge', '--no-ff', '-m', 'merge feature', 'feature'], check=True, capture_output=True)
            merge = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], text=True).strip()
            self.assertEqual(subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD^1'], text=True).strip(), base)
            self.assertEqual(subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD^2'], text=True).strip(), feature)
            bound = qualification.bind_checkout_identity(repo, 'pull_request', merge, feature, base)
            self.assertEqual(bound['event_sha'], merge)
            self.assertEqual(bound['pr_head_sha'], feature)
            self.assertNotEqual(bound['pr_head_sha'], bound['event_sha'])
            with self.assertRaisesRegex(qualification.QualificationRefused, 'commit-header parent 2'):
                qualification.bind_checkout_identity(repo, 'pull_request', merge, 'd' * 40, base)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'checkout HEAD does not match'):
                qualification.bind_checkout_identity(repo, 'pull_request', base, feature, base)
            subprocess.run(git + ['checkout', '--detach', base], check=True, capture_output=True)
            with self.assertRaisesRegex(qualification.QualificationRefused, 'exactly two commit-header parents'):
                qualification.bind_checkout_identity(repo, 'pull_request', base, feature, 'e' * 40)
            subprocess.run(git + ['checkout', 'main'], check=True, capture_output=True)
            (repo / rel).write_text('dirty\n')
            with self.assertRaisesRegex(qualification.QualificationRefused, 'differ from HEAD'):
                qualification.assert_clean_copy_sources(repo, paths=(rel,))
            subprocess.run(git + ['checkout', '--', rel], check=True, capture_output=True)
            qualification.assert_clean_copy_sources(repo, paths=(rel,))
            stray = repo / 'untracked.txt'
            stray.write_text('ignored\n')
            qualification.assert_clean_copy_sources(repo, paths=(rel,))

    @unittest.skipUnless(shutil.which('git'), 'git is not available in this interpreter image')
    def test_file_url_depth1_commit_header_parents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            origin = root / 'origin'
            shallow = root / 'shallow'
            local_clone = root / 'local-clone'
            origin.mkdir()
            git = ['git', '-C', str(origin), '-c', 'user.email=isolated@example.invalid',
                   '-c', 'user.name=isolated', '-c', 'commit.gpgsign=false']
            subprocess.run(['git', '-C', str(origin), 'init', '-b', 'main'], check=True, capture_output=True)
            self._git_commit(git, origin, 'f.txt', 'base\n', 'base')
            base = subprocess.check_output(['git', '-C', str(origin), 'rev-parse', 'HEAD'], text=True).strip()
            subprocess.run(git + ['checkout', '-b', 'feature'], check=True, capture_output=True)
            self._git_commit(git, origin, 'f.txt', 'feature\n', 'feature')
            feature = subprocess.check_output(['git', '-C', str(origin), 'rev-parse', 'HEAD'], text=True).strip()
            subprocess.run(git + ['checkout', 'main'], check=True, capture_output=True)
            subprocess.run(git + ['merge', '--no-ff', '-m', 'merge feature', 'feature'], check=True, capture_output=True)
            merge = subprocess.check_output(['git', '-C', str(origin), 'rev-parse', 'HEAD'], text=True).strip()
            subprocess.run(['git', '-C', str(origin), 'config', 'uploadpack.allowAnySHA1InWant', 'true'], check=True)
            subprocess.run(['git', '-C', str(origin), 'config', 'uploadpack.allowReachableSHA1InWant', 'true'], check=True)
            shallow.mkdir()
            subprocess.run(['git', '-C', str(shallow), 'init'], check=True, capture_output=True)
            fetch = subprocess.run(
                ['git', '-C', str(shallow), 'fetch', '--depth=1', 'file://' + str(origin),
                 '+' + merge + ':refs/remotes/pull/1/merge'],
                capture_output=True, text=True)
            self.assertEqual(fetch.returncode, 0, fetch.stderr)
            subprocess.run(
                ['git', '-C', str(shallow), 'checkout', '--force', 'refs/remotes/pull/1/merge'],
                check=True, capture_output=True)
            self.assertTrue((shallow / '.git' / 'shallow').is_file())
            peeled = subprocess.run(['git', '-C', str(shallow), 'rev-parse', 'HEAD^1'], capture_output=True, text=True)
            self.assertNotEqual(peeled.returncode, 0)
            self.assertIn('unknown revision', peeled.stderr)
            self.assertEqual(qualification.commit_header_parents(shallow), [base, feature])
            bound = qualification.bind_checkout_identity(shallow, 'pull_request', merge, feature, base)
            self.assertEqual(bound['pr_base_sha'], base)
            self.assertEqual(bound['pr_head_sha'], feature)
            self.assertEqual(bound['event_sha'], merge)
            cloned = subprocess.run(
                ['git', 'clone', '--depth', '1', str(origin), str(local_clone)],
                capture_output=True, text=True)
            self.assertEqual(cloned.returncode, 0, cloned.stderr)
            self.assertIn('depth is ignored', cloned.stderr)
            self.assertFalse((local_clone / '.git' / 'shallow').exists())
            local_peel = subprocess.run(
                ['git', '-C', str(local_clone), 'rev-parse', 'HEAD^1'], capture_output=True, text=True)
            self.assertEqual(local_peel.returncode, 0, local_peel.stderr)

    def _git_commit(self, git, repo, rel, content, message):
        path = repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        subprocess.run(git + ['add', '--', rel], check=True, capture_output=True)
        subprocess.run(git + ['commit', '-m', message], check=True, capture_output=True)


def base_parser(repo):
    source = subprocess.check_output(
        ['git', '-C', str(repo), 'show',
         '9435327c2922ae1560fb6b6bcef6e7c745eb7fa1:scripts/book-copy-writer/native-pipeline/candidate_qualification.py'],
        text=True)
    tree = ast.parse(source)
    chunks = []
    for node in tree.body:
        if isinstance(node, ast.Assign):
            names = [target.id for target in node.targets if isinstance(target, ast.Name)]
            if 'MARKER_VERSIONS' in names:
                chunks.append(ast.get_source_segment(source, node))
        elif isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in {
                'QualificationRefused', 'typing_extensions_marker', 'evaluate_python_version_marker',
                '_version_pair', 'required_distributions', 'marker_table'}:
            chunks.append(ast.get_source_segment(source, node))
    namespace = {}
    exec(compile('\n\n'.join(chunks), 'base-candidate-qualification.py', 'exec'), namespace)
    return namespace


def assignments_from_source(source):
    result = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            result[node.targets[0].id] = ast.literal_eval(node.value)
    return result


if __name__ == '__main__': unittest.main()
