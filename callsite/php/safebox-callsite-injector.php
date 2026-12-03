<?php
/**
 * safebox-callsite-injector.php
 *
 * Loaded via auto_prepend_file on the read-only dm-verity root.
 * Wraps PDO and mysqli to prepend /* _sb:INDEX * / to every SQL query.
 *
 * The call-site map is loaded from /etc/safebox/callsite-map.json at
 * startup. Each entry maps "file:line" to an integer index. When the
 * wrapper executes a query, it calls debug_backtrace() to find the
 * calling file:line, looks it up in the map, and prepends the index
 * as a SQL comment. If the caller is not in the map (injected code,
 * eval, deserialization chain), it uses index -1.
 *
 * The proxy on the Executor reads the comment, strips it before
 * forwarding to MySQL, and uses the index for enforcement.
 *
 * Usage:
 *   php.ini: auto_prepend_file = /etc/safebox/safebox-callsite-injector.php
 *   Or: php -d auto_prepend_file=/etc/safebox/safebox-callsite-injector.php script.php
 */

// ── Load the call-site map ───────────────────────────────────────────────

$SAFEBOX_CALLSITE_MAP_PATH = getenv('SAFEBOX_CALLSITE_MAP') ?: '/etc/safebox/callsite-map.json';

$_SAFEBOX_CALLSITE_MAP = null;

function _safebox_load_callsite_map() {
    global $_SAFEBOX_CALLSITE_MAP, $SAFEBOX_CALLSITE_MAP_PATH;
    if ($_SAFEBOX_CALLSITE_MAP !== null) return;

    if (file_exists($SAFEBOX_CALLSITE_MAP_PATH)) {
        $raw = file_get_contents($SAFEBOX_CALLSITE_MAP_PATH);
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) {
            // Build a lookup: "file:line" => index
            $_SAFEBOX_CALLSITE_MAP = array();
            foreach ($decoded as $index => $entry) {
                if (isset($entry['file']) && isset($entry['line'])) {
                    $key = $entry['file'] . ':' . $entry['line'];
                    $_SAFEBOX_CALLSITE_MAP[$key] = (int)$index;
                }
            }
            return;
        }
    }
    // No map or invalid: allow all queries with index -2 (map missing)
    $_SAFEBOX_CALLSITE_MAP = array();
}

// ── Look up the call-site index from the backtrace ───────────────────────

function _safebox_get_callsite_index() {
    global $_SAFEBOX_CALLSITE_MAP;
    _safebox_load_callsite_map();

    if (empty($_SAFEBOX_CALLSITE_MAP)) return -2; // no map loaded

    $trace = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 10);

    // Walk the stack to find the first frame outside this file and
    // outside PDO/mysqli internals
    $thisFile = __FILE__;
    foreach ($trace as $frame) {
        if (!isset($frame['file'])) continue;
        if ($frame['file'] === $thisFile) continue;

        // Normalize the path: strip the app root prefix if present
        $file = $frame['file'];
        $appRoot = getenv('SAFEBOX_APP_ROOT') ?: '/var/www/html';
        if (strpos($file, $appRoot) === 0) {
            $file = substr($file, strlen($appRoot) + 1);
        }

        $key = $file . ':' . $frame['line'];
        if (isset($_SAFEBOX_CALLSITE_MAP[$key])) {
            return $_SAFEBOX_CALLSITE_MAP[$key];
        }
    }

    return -1; // unknown call site
}

// ── Prepend the call-site comment to SQL ─────────────────────────────────

function _safebox_tag_sql($sql) {
    $index = _safebox_get_callsite_index();
    return "/* _sb:{$index} */ " . $sql;
}

// ── PDO wrapper ──────────────────────────────────────────────────────────

class SafeboxPDO extends PDO {
    public function query($sql, ...$args) {
        return parent::query(_safebox_tag_sql($sql), ...$args);
    }

    public function exec($sql) {
        return parent::exec(_safebox_tag_sql($sql));
    }

    public function prepare($sql, $options = array()) {
        return new SafeboxPDOStatement(
            parent::prepare(_safebox_tag_sql($sql), $options),
            $sql
        );
    }
}

class SafeboxPDOStatement {
    private $_stmt;
    private $_sql;

    public function __construct($stmt, $sql) {
        $this->_stmt = $stmt;
        $this->_sql = $sql;
    }

    public function execute($params = null) {
        return $this->_stmt->execute($params);
    }

    public function fetch($mode = PDO::FETCH_BOTH, $cursorOrientation = PDO::FETCH_ORI_NEXT, $cursorOffset = 0) {
        return $this->_stmt->fetch($mode, $cursorOrientation, $cursorOffset);
    }

    public function fetchAll($mode = PDO::FETCH_BOTH, ...$args) {
        return $this->_stmt->fetchAll($mode, ...$args);
    }

    public function fetchColumn($column = 0) {
        return $this->_stmt->fetchColumn($column);
    }

    public function rowCount() {
        return $this->_stmt->rowCount();
    }

    public function bindParam($param, &$variable, $type = PDO::PARAM_STR, $length = null, $driverOptions = null) {
        return $this->_stmt->bindParam($param, $variable, $type, $length, $driverOptions);
    }

    public function bindValue($param, $value, $type = PDO::PARAM_STR) {
        return $this->_stmt->bindValue($param, $value, $type);
    }

    public function closeCursor() {
        return $this->_stmt->closeCursor();
    }

    public function columnCount() {
        return $this->_stmt->columnCount();
    }

    public function errorCode() {
        return $this->_stmt->errorCode();
    }

    public function errorInfo() {
        return $this->_stmt->errorInfo();
    }

    public function __call($name, $args) {
        return call_user_func_array(array($this->_stmt, $name), $args);
    }
}

// ── mysqli wrapper ───────────────────────────────────────────────────────

class SafeboxMysqli extends mysqli {
    public function query($sql, $resultmode = MYSQLI_STORE_RESULT) {
        return parent::query(_safebox_tag_sql($sql), $resultmode);
    }

    public function prepare($sql) {
        return parent::prepare(_safebox_tag_sql($sql));
    }

    public function real_query($sql) {
        return parent::real_query(_safebox_tag_sql($sql));
    }

    public function multi_query($sql) {
        // Tag each statement in a multi-query
        $statements = explode(';', $sql);
        $tagged = array();
        foreach ($statements as $stmt) {
            $stmt = trim($stmt);
            if ($stmt !== '') {
                $tagged[] = _safebox_tag_sql($stmt);
            }
        }
        return parent::multi_query(implode('; ', $tagged));
    }
}
