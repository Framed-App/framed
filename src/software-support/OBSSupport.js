const SoftwareSupport = require('./SoftwareSupport.js');
const { OBSWebSocket } = require('obs-websocket-js');

const GET_PERFORMANCE_INTERVAL = 4 * 1000;

function errorMessage(e) {
	return e && e.message ? e.message : String(e);
}

class OBSSupport extends SoftwareSupport {
	constructor(_config, _eventEmitter, _log) {
		super(_config, _eventEmitter, _log);

		this.obs = null;
		this._authenticated = false;
		this._isLive = false;
		this._interval = null;
		this._polling = false;
		this._ignoreNextDroppedFrames = false;

		this._droppedFramesLatest = 0;
		this._scenes = [];
	}

	isConnected() {
		return this._authenticated;
	}

	_streamWentLive(ignore = false) {
		this.log.info('Stream started');
		this._extEventEmitter.emit('resetStreamDiagnosticsData');

		this._isLive = true;
		this._droppedFramesLatest = 0;
		this._ignoreNextDroppedFrames = ignore;

		if (ignore) {
			this.log.info('Dropped frames detected while isLive is false. Assuming app was opened after streamer went live.');
		}
	}

	_handleStreamStopped() {
		this.log.info('Stream stopped');
		this._isLive = false;
		this._droppedFramesLatest = 0;
		this._ignoreNextDroppedFrames = false;
	}

	// obs-websocket v5 does not emit stream status updates, so poll
	// GetStreamStatus on the same interval used by the other
	// SoftwareSupport classes. Polling runs while connected, not just
	// while live, so a missed StreamStateChanged event cannot leave
	// Framed stuck in a not-live state.
	_startPolling() {
		if (this._interval) return;

		this._interval = setInterval(() => {
			this._pollStreamStatus();
		}, GET_PERFORMANCE_INTERVAL);
	}

	async _pollStreamStatus() {
		if (!this.obs || !this._authenticated || this._polling) return;

		this._polling = true;

		try {
			var status = await this.obs.call('GetStreamStatus');

			if (!status.outputActive) {
				if (this._isLive) {
					this._handleStreamStopped();
				}

				return;
			}

			if (!this._isLive) {
				this._streamWentLive(status.outputSkippedFrames !== 0);
			}

			this._processPerformance(status.outputSkippedFrames);
		} catch (e) {
			this.log.error(`Failed to get OBS stream status: ${errorMessage(e)}`);
		} finally {
			this._polling = false;
		}
	}

	_processPerformance(_nowDroppedFrames) {
		var timestamp = Date.now();
		this._extEventEmitter.emit('frame', {
			x: timestamp,
			y: _nowDroppedFrames
		});

		if (_nowDroppedFrames > this._droppedFramesLatest && !this._ignoreNextDroppedFrames) {
			this._droppedFramesLatest = _nowDroppedFrames;
			this._extEventEmitter.emit('addToStreamDiagnosticsData', timestamp, _nowDroppedFrames);
			this._runDiagnostics(timestamp);
		}

		if (this._ignoreNextDroppedFrames) {
			this._droppedFramesLatest = _nowDroppedFrames;
			this._ignoreNextDroppedFrames = false;
		}
	}

	_runDiagnostics(timestamp) {
		this.log.info('Dropped frames detected, running diagnostics');
		this._extEventEmitter.emit('runStreamDiagnostics', timestamp);
	}

	_getScenes(cb) {
		this.obs.call('GetSceneList').then((scenes) => {
			cb(null, {
				currentScene: scenes.currentProgramSceneName,
				scenes: scenes.scenes.map((s) => s.sceneName)
			});
		}).catch((e) => {
			cb(e, null);
		});
	}

	connect() {
		if (this._authenticated) return this.log.warn('OBS connection already established');

		this.obs = new OBSWebSocket();

		this.obs.on('ConnectionClosed', () => {
			this.log.info('OBS connection closed');
			this._extEventEmitter.emit('connectedState', false);
			this._authenticated = false;
			this._isLive = false;
			this._polling = false;
			this._droppedFramesLatest = 0;
			this._ignoreNextDroppedFrames = false;

			if (this._interval) {
				clearInterval(this._interval);
				this._interval = null;
			}
		});

		this.obs.on('ConnectionError', (err) => {
			this.log.error('OBS socket error:', err);
		});

		this.obs.on('StreamStateChanged', (data) => {
			if (data.outputActive && !this._isLive) {
				this._pollStreamStatus();
			} else if (!data.outputActive && this._isLive) {
				this._handleStreamStopped();
			}
		});

		this.obs.connect(`ws://${this.config.ip}:${this.config.port}`, this.config.token || undefined, {
			rpcVersion: 1
		}).then(() => {
			this.log.info('Connected to OBS');
			this._authenticated = true;
			this._extEventEmitter.emit('connectedState', true);

			this._startPolling();

			// Detect whether the stream was already live before Framed connected.
			this._pollStreamStatus();
		}).catch((err) => {
			var message = errorMessage(err);
			this.log.error(`Failed to connect to OBS: ${message}`);
			this._extEventEmitter.emit('error', `Failed to connect to OBS: ${message}`);

			if (this.obs) {
				this.obs.removeAllListeners();
				this.obs = null;
			}
		});
	}

	disconnect() {
		if (!this.obs) return;

		this.log.info('Disconnecting from OBS');

		this.obs.disconnect();
		this.obs = null;
		this._authenticated = false;
		this._isLive = false;
		this._polling = false;
		this._extEventEmitter.emit('connectedState', false);
		this._droppedFramesLatest = 0;
		this._ignoreNextDroppedFrames = false;

		if (this._interval) {
			clearInterval(this._interval);
			this._interval = null;
		}
	}

	getSceneList(cb) {
		this._getScenes((err, data) => {
			if (err) {
				return cb(err, null);
			}

			this._scenes = data.scenes;
			cb(null, data);
		});
	}

	switchToScene(scene) {
		if (!this._scenes.includes(scene)) return;

		this.obs.call('SetCurrentProgramScene', {
			sceneName: scene
		}).catch((e) => {
			this.log.error(`Failed to switch OBS scene: ${errorMessage(e)}`);
		});
	}
}

module.exports = OBSSupport;
