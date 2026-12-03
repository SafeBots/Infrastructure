# callsite/ruby/safebox_callsite_injector.rb
#
# Railtie initializer + ActiveRecord subscriber for call-site index injection.
# Loaded automatically in Rails via the Railtie when the gem is in the Gemfile,
# or manually via require in a non-Rails Ruby app.
#
# Prepends /* _sb:INDEX */ to every SQL query. The index is looked up from
# the call-site map using caller_locations. Unknown call sites get index -1.
#
# The call-site map is loaded from /etc/safebox/callsite-map.json on the
# read-only dm-verity root. The map is generated at deploy time by the
# static analyzer (analyze-callsites.js or analyze-callsites.rb).

require 'json'

module Safebox
  module CallsiteInjector

    MAP_PATH = ENV.fetch('SAFEBOX_CALLSITE_MAP', '/etc/safebox/callsite-map.json')
    APP_ROOT = ENV.fetch('SAFEBOX_APP_ROOT', Dir.pwd)

    @callsite_map = nil
    @loaded = false

    class << self
      def load_map
        return if @loaded
        @loaded = true

        if File.exist?(MAP_PATH)
          raw = JSON.parse(File.read(MAP_PATH))
          @callsite_map = {}
          raw.each do |index, entry|
            key = "#{entry['file']}:#{entry['line']}"
            @callsite_map[key] = index.to_i
          end
        else
          @callsite_map = {}
        end
      rescue => e
        $stderr.puts "[safebox] failed to load callsite map: #{e.message}"
        @callsite_map = {}
      end

      def lookup_index
        load_map

        return -2 if @callsite_map.empty?

        # Walk the call stack to find the first frame in app code
        caller_locations(2, 15).each do |loc|
          path = loc.path
          next if path.include?('safebox_callsite_injector')
          next if path.include?('/gems/')
          next if path.include?('activerecord')

          # Normalize: strip app root prefix
          rel_path = if path.start_with?(APP_ROOT)
            path[(APP_ROOT.length + 1)..]
          else
            path
          end

          key = "#{rel_path}:#{loc.lineno}"
          index = @callsite_map[key]
          return index if index

          # Try without line number variance (+/- 2 lines for minor diffs)
          (-2..2).each do |offset|
            next if offset == 0
            alt_key = "#{rel_path}:#{loc.lineno + offset}"
            index = @callsite_map[alt_key]
            return index if index
          end
        end

        -1 # unknown call site
      end

      def tag_sql(sql)
        index = lookup_index
        "/* _sb:#{index} */ #{sql}"
      end
    end

    # ── ActiveRecord integration via prepend ──────────────────────────────
    #
    # We prepend a module to the database adapter's exec_query and related
    # methods. This is cleaner than monkey-patching and survives adapter
    # reloads.

    module AdapterPatch
      def exec_query(sql, name = "SQL", binds = [], prepare: false, async: false, **kwargs)
        super(Safebox::CallsiteInjector.tag_sql(sql), name, binds, prepare: prepare, async: async, **kwargs)
      end

      def execute(sql, name = nil, **kwargs)
        super(Safebox::CallsiteInjector.tag_sql(sql), name, **kwargs)
      end

      def exec_delete(sql, name = nil, binds = [])
        super(Safebox::CallsiteInjector.tag_sql(sql), name, binds)
      end

      def exec_update(sql, name = nil, binds = [])
        super(Safebox::CallsiteInjector.tag_sql(sql), name, binds)
      end

      def exec_insert(sql, name = nil, binds = [], pk = nil, sequence_name = nil)
        super(Safebox::CallsiteInjector.tag_sql(sql), name, binds, pk, sequence_name)
      end
    end

    # ── Railtie (auto-loads in Rails apps) ────────────────────────────────

    if defined?(Rails::Railtie)
      class Railtie < Rails::Railtie
        initializer 'safebox.callsite_injector' do
          ActiveSupport.on_load(:active_record) do
            ActiveRecord::ConnectionAdapters::AbstractAdapter.prepend(
              Safebox::CallsiteInjector::AdapterPatch
            )
            Safebox::CallsiteInjector.load_map
            count = Safebox::CallsiteInjector.instance_variable_get(:@callsite_map)&.size || 0
            Rails.logger.info "[safebox] call-site injector loaded: #{count} entries"
          end
        end
      end
    end

    # ── Manual activation (non-Rails) ─────────────────────────────────────

    def self.activate!
      return unless defined?(ActiveRecord)
      ActiveRecord::ConnectionAdapters::AbstractAdapter.prepend(AdapterPatch)
      load_map
    end

  end
end
