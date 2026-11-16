'use strict';

/**
 * Safecloud Storage — Archive backend
 *
 * Reads (and optionally writes) Safecloud chunks from a portable archive.
 * An archive is encrypted chunks in a container that can live anywhere:
 *
 *   - A directory on disk (shard layout: {path}/{cid[0..1]}/{cid}.bin)
 *   - A single .safecloud archive file (header + packed chunks + index)
 *   - An attached block volume (EBS, persistent disk — just a directory)
 *   - A file in IndexedDB or browser cache (via the packed format)
 *   - Anywhere you can store bytes (S3, USB, CDN, torrent)
 *
 * The chunks inside are already AES-256-GCM encrypted with the Safecloud
 * HKDF key tree. The archive itself needs no encryption — it's opaque
 * ciphertext without the keys. You may have keys to some roots but not
 * others; each file or group of files has its own derived key.
 *
 * Two formats:
 *
 *   DIRECTORY — the same shard layout as the Filesystem backend:
 *     {path}/{cid[0..1]}/{cid}.bin
 *   Efficient for large archives (model weights) where you read individual
 *   chunks without loading the whole thing. Auto-detected when the path is
 *   a directory.
 *
 *   PACKED (.safecloud) — a single file containing all chunks plus an index:
 *     [4 bytes magic "SFCL"]
 *     [2 bytes version (1)]
 *     [chunk0][chunk1]...[chunkN]
 *     [index: JSON { cids: [{cid, offset, length}, ...], manifest: {...} }]
 *     [4 bytes index offset (uint32 BE)]
 *     [4 bytes magic "SFCL"]
 *   Efficient for distribution (one file to download/copy/seed). The trailing
 *   magic + index offset lets the reader find the index without scanning.
 *   Auto-detected when the path is a file starting with "SFCL".
 *
 * Config keys (under Safecloud.storage.archive):
 *   path          string   Required. Path to directory or .safecloud file.
 *   allowWrites   boolean  Default false. True for provisioning/packing.
 *   label         string   Optional human-readable label for logs.
 *
 * @class Safecloud.Storage.Archive
 * @static
 */

var fs   = require('fs');
var path = require('path');

var MAGIC       = Buffer.from('SFCL');
var VERSION     = 1;
var MARKER_FILE = '.safecloud-volume';  // compat with volume discovery

var ArchiveStorage = {

    _path:        null,
    _label:       null,
    _ready:       false,
    _allowWrites: false,
    _format:      null,   // 'directory' or 'packed'
    _manifest:    null,

    // Packed format state
    _fd:          null,   // file descriptor for packed archive reads
    _index:       null,   // { cids: [{cid, offset, length}, ...] }
    _cidMap:      null,   // Map<cid, {offset, length}> for O(1) lookup

    /**
     * init(config)
     * @param {Object} config
     * @returns {Promise<void>}
     */
    init: function (config) {
        var self = this;
        config = config || {};
        self._allowWrites = !!config.allowWrites;
        self._label = config.label || 'archive';

        return new Promise(function (resolve, reject) {
            var archivePath = config.path;
            if (!archivePath) {
                return reject(new Error(
                    'Safecloud.Storage.Archive: path is required'
                ));
            }

            fs.stat(archivePath, function (err, st) {
                if (err) {
                    if (self._allowWrites && !st) {
                        // Create directory for writing
                        fs.mkdir(archivePath, { recursive: true }, function (mkErr) {
                            if (mkErr) return reject(mkErr);
                            self._path = archivePath;
                            self._format = 'directory';
                            self._ready = true;
                            resolve();
                        });
                        return;
                    }
                    return reject(new Error(
                        'Safecloud.Storage.Archive: path does not exist: ' +
                        archivePath + ': ' + err.message
                    ));
                }

                if (st.isDirectory()) {
                    self._path = archivePath;
                    self._format = 'directory';
                    self._ready = true;
                    self._loadDirectoryManifest();
                    resolve();
                } else if (st.isFile()) {
                    self._initPacked(archivePath, function (packErr) {
                        if (packErr) return reject(packErr);
                        self._path = archivePath;
                        self._format = 'packed';
                        self._ready = true;
                        resolve();
                    });
                } else {
                    reject(new Error(
                        'Safecloud.Storage.Archive: path is neither file nor directory'
                    ));
                }
            });
        });
    },

    // ── Read operations (both formats) ───────────────────────────────────

    /**
     * get(cid)
     * @param {string} cid
     * @returns {Promise<Buffer|null>}
     */
    get: function (cid) {
        if (!this._ready) {
            return Promise.reject(new Error('Safecloud.Storage.Archive: not initialised'));
        }
        return this._format === 'packed'
            ? this._getFromPacked(cid)
            : this._getFromDirectory(cid);
    },

    /**
     * has(cid)
     * @param {string} cid
     * @returns {Promise<boolean>}
     */
    has: function (cid) {
        if (!this._ready) {
            return Promise.reject(new Error('Safecloud.Storage.Archive: not initialised'));
        }
        if (this._format === 'packed') {
            return Promise.resolve(this._cidMap ? this._cidMap.has(cid) : false);
        }
        var self = this;
        return new Promise(function (resolve) {
            fs.access(self._dirPathFor(cid), fs.constants.F_OK, function (err) {
                resolve(!err);
            });
        });
    },

    /**
     * list(prefix)
     * @param {string} prefix
     * @returns {Promise<string[]>}
     */
    list: function (prefix) {
        if (!this._ready) {
            return Promise.reject(new Error('Safecloud.Storage.Archive: not initialised'));
        }
        prefix = prefix || '';
        if (this._format === 'packed') {
            return this._listFromPacked(prefix);
        }
        return this._listFromDirectory(prefix);
    },

    // ── Write operations (directory format only, provisioning mode) ──────

    /**
     * put(cid, buf)
     * @param {string} cid
     * @param {Buffer} buf
     * @returns {Promise<void>}
     */
    put: function (cid, buf) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!self._ready) {
                return reject(new Error('Safecloud.Storage.Archive: not initialised'));
            }
            if (!self._allowWrites) {
                return reject(new Error(
                    'Safecloud.Storage.Archive [' + self._label + ']: ' +
                    'writes not allowed (set allowWrites for provisioning)'
                ));
            }
            if (self._format === 'packed') {
                return reject(new Error(
                    'Safecloud.Storage.Archive: cannot write to a packed archive; ' +
                    'use a directory, then pack with safecloud-pack'
                ));
            }
            var filePath = self._dirPathFor(cid);
            var dir      = path.dirname(filePath);
            fs.mkdir(dir, { recursive: true }, function (err) {
                if (err) return reject(err);
                fs.writeFile(filePath, buf, function (err2) {
                    if (err2) return reject(err2);
                    resolve();
                });
            });
        });
    },

    /**
     * delete(cid)
     * @param {string} cid
     * @returns {Promise<void>}
     */
    delete: function (cid) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!self._ready) {
                return reject(new Error('Safecloud.Storage.Archive: not initialised'));
            }
            if (!self._allowWrites) {
                return reject(new Error(
                    'Safecloud.Storage.Archive [' + self._label + ']: deletes not allowed'
                ));
            }
            if (self._format === 'packed') {
                return reject(new Error('Cannot delete from packed archive'));
            }
            fs.unlink(self._dirPathFor(cid), function (err) {
                if (err && err.code !== 'ENOENT') return reject(err);
                resolve();
            });
        });
    },

    /**
     * stat() — volume/archive metadata.
     * @returns {Promise<Object>}
     */
    stat: function () {
        var self = this;
        return self.list('').then(function (cids) {
            return {
                path:       self._path,
                format:     self._format,
                label:      self._label,
                chunkCount: cids.length,
                manifest:   self._manifest,
                ready:      self._ready,
                writable:   self._allowWrites
            };
        });
    },

    // ── Directory format internals ───────────────────────────────────────

    _dirPathFor: function (cid) {
        var s     = (cid || '').slice(0, 2);
        var shard = s.length === 2 ? s : '__';
        return path.join(this._path, shard, cid + '.bin');
    },

    _getFromDirectory: function (cid) {
        var self = this;
        return new Promise(function (resolve, reject) {
            fs.readFile(self._dirPathFor(cid), function (err, data) {
                if (err) {
                    if (err.code === 'ENOENT') return resolve(null);
                    return reject(err);
                }
                resolve(data);
            });
        });
    },

    _listFromDirectory: function (prefix) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var shardFilter = prefix.length >= 2 ? prefix.slice(0, 2) : null;

            fs.readdir(self._path, function (err, entries) {
                if (err) {
                    if (err.code === 'ENOENT') return resolve([]);
                    return reject(err);
                }

                var shards = entries.filter(function (e) {
                    return e.length === 2 && (!shardFilter || e === shardFilter);
                });

                var results = [];
                var pending = shards.length;
                if (!pending) return resolve(results);

                shards.forEach(function (shard) {
                    fs.readdir(path.join(self._path, shard), function (err2, files) {
                        if (!err2) {
                            files.forEach(function (f) {
                                if (f.endsWith('.bin')) {
                                    var c = f.slice(0, -4);
                                    if (!prefix || c.startsWith(prefix)) results.push(c);
                                }
                            });
                        }
                        if (--pending === 0) resolve(results);
                    });
                });
            });
        });
    },

    _loadDirectoryManifest: function () {
        try {
            var raw = fs.readFileSync(path.join(this._path, MARKER_FILE), 'utf8');
            this._manifest = JSON.parse(raw);
        } catch (e) {
            this._manifest = null;
        }
    },

    // ── Packed format internals ──────────────────────────────────────────

    /**
     * Read the packed archive index from the trailing bytes.
     * Format: [chunks...][index JSON][4-byte index offset BE][4-byte SFCL]
     */
    _initPacked: function (filePath, cb) {
        var self = this;

        fs.open(filePath, 'r', function (err, fd) {
            if (err) return cb(err);

            // Read trailing 8 bytes: [4-byte index offset][4-byte magic]
            var trailer = Buffer.alloc(8);
            fs.fstat(fd, function (err2, st) {
                if (err2) { fs.closeSync(fd); return cb(err2); }
                if (st.size < 16) { fs.closeSync(fd); return cb(new Error('Archive too small')); }

                fs.read(fd, trailer, 0, 8, st.size - 8, function (err3, nread) {
                    if (err3) { fs.closeSync(fd); return cb(err3); }

                    // Verify trailing magic
                    if (!trailer.slice(4, 8).equals(MAGIC)) {
                        fs.closeSync(fd);
                        return cb(new Error(
                            'Safecloud.Storage.Archive: not a valid .safecloud file ' +
                            '(trailing magic mismatch)'
                        ));
                    }

                    var indexOffset = trailer.readUInt32BE(0);

                    // Read the index JSON
                    var indexLen = st.size - 8 - indexOffset;
                    if (indexLen <= 0 || indexLen > 100 * 1024 * 1024) {
                        fs.closeSync(fd);
                        return cb(new Error('Archive index size out of range: ' + indexLen));
                    }

                    var indexBuf = Buffer.alloc(indexLen);
                    fs.read(fd, indexBuf, 0, indexLen, indexOffset, function (err4) {
                        if (err4) { fs.closeSync(fd); return cb(err4); }

                        try {
                            var index = JSON.parse(indexBuf.toString('utf8'));
                            self._index = index;
                            self._manifest = index.manifest || null;
                            self._fd = fd;

                            // Build O(1) lookup map
                            self._cidMap = new Map();
                            var entries = index.cids || [];
                            for (var i = 0; i < entries.length; i++) {
                                var e = entries[i];
                                self._cidMap.set(e.cid, {
                                    offset: e.offset,
                                    length: e.length
                                });
                            }

                            cb(null);
                        } catch (parseErr) {
                            fs.closeSync(fd);
                            cb(new Error('Archive index parse error: ' + parseErr.message));
                        }
                    });
                });
            });
        });
    },

    _getFromPacked: function (cid) {
        var self = this;
        return new Promise(function (resolve, reject) {
            if (!self._cidMap || !self._cidMap.has(cid)) return resolve(null);

            var entry = self._cidMap.get(cid);
            var buf   = Buffer.alloc(entry.length);

            fs.read(self._fd, buf, 0, entry.length, entry.offset, function (err) {
                if (err) return reject(err);
                resolve(buf);
            });
        });
    },

    _listFromPacked: function (prefix) {
        var results = [];
        if (this._cidMap) {
            this._cidMap.forEach(function (_, cid) {
                if (!prefix || cid.startsWith(prefix)) results.push(cid);
            });
        }
        return Promise.resolve(results);
    },

    /** Reset state for test isolation. */
    _reset: function () {
        if (this._fd !== null) {
            try { fs.closeSync(this._fd); } catch (e) {}
        }
        this._path = null;
        this._label = null;
        this._ready = false;
        this._allowWrites = false;
        this._format = null;
        this._manifest = null;
        this._fd = null;
        this._index = null;
        this._cidMap = null;
    }
};

module.exports = ArchiveStorage;
