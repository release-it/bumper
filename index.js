import { readFileSync, writeFileSync } from 'node:fs';
import { EOL } from 'node:os';
import glob from 'fast-glob';
import { castArray, get, set } from 'lodash-es';
import detectIndent from 'detect-indent';
import {
  binaryTag,
  CORE_SCHEMA,
  dump as dumpYaml,
  legacyMapTag,
  loadAll as loadYamlDocuments,
  mergeTag,
  omapTag,
  pairsTag,
  setTag,
  timestampTag,
  YAMLException
} from 'js-yaml';
import toml from '@iarna/toml';
import { patch } from '@decimalturn/toml-patch';
import ini from 'ini';
import { normalize } from 'verkit';
import { Plugin } from 'release-it';
import * as cheerio from 'cheerio';

const isString = value => typeof value === 'string';
const yamlSchema = CORE_SCHEMA.withTags(binaryTag, legacyMapTag, mergeTag, omapTag, pairsTag, setTag, timestampTag);

const mimeTypesMap = {
  'application/json': 'json',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/toml': 'toml',
  'text/toml': 'toml',
  'text/x-properties': 'ini',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/xhtml+xml': 'html',
  'text/html': 'html',
  'text/plain': 'text'
};

const extensionsMap = {
  json: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  xml: 'xml',
  html: 'html',
  xhtml: 'html',
  txt: 'text'
};

const parseFileOption = option => {
  const file = isString(option) ? option : option.file;
  const mimeType = typeof option !== 'string' ? option.type : null;
  const path = (typeof option !== 'string' && option.path) || 'version';
  const consumeWholeFile = typeof option !== 'string' ? option.consumeWholeFile : false;
  const versionPrefix = typeof option !== 'string' ? option.versionPrefix : null;
  return { file, mimeType, path, consumeWholeFile, versionPrefix };
};

const getFileType = (file, mimeType) => {
  if (mimeType) return mimeTypesMap[mimeType] || 'text';
  const ext = file.split('.').pop();
  return extensionsMap[ext] || 'text';
};

const detectNewline = (string = '') => {
  const newlines = string.match(/(?:\r?\n)/g) || [];
  if (newlines.length === 0) return '\n';
  const crlf = newlines.filter(newline => newline === '\r\n').length;
  const lf = newlines.length - crlf;
  return crlf > lf ? '\r\n' : '\n';
};

const parse = async (data, type) => {
  switch (type) {
    case 'json':
      return JSON.parse(data);
    case 'yaml': {
      const documents = loadYamlDocuments(data, { schema: yamlSchema });
      if (documents.length > 1) {
        throw new YAMLException('expected a single document in the stream, but found more');
      }
      return documents[0];
    }
    case 'toml': {
      return toml.parse(data.replace(/(\r\n)/g, '\n'));
    }
    case 'ini':
      return ini.parse(data);
    case 'xml':
      return cheerio.load(data, { xmlMode: true });
    case 'html':
      return cheerio.load(data);
    default: // text
      return (data || '').toString();
  }
};

class Bumper extends Plugin {
  async getLatestVersion() {
    const { in: option } = this.options;
    if (!option) return;
    const { file, mimeType, path, consumeWholeFile } = parseFileOption(option);
    if (file) {
      const type = getFileType(file, mimeType);
      let data;

      try {
        data = readFileSync(file, 'utf8');
      } catch (error) {
        data = '{}';
      }

      const parsed = await parse(data, type);

      let version = undefined;
      switch (type) {
        case 'json':
        case 'yaml':
        case 'toml':
        case 'ini':
          version = get(parsed, path);
          break;
        case 'xml':
        case 'html':
          const element = parsed(path);
          if (!element.length) {
            throw new Error(`Failed to find the element with the provided selector: ${path}`);
          }
          version = element.text();
          break;
        default: // text
          version = parsed.trim();
      }

      return normalize(version);
    }
    return null;
  }

  async bump(version) {
    const { out } = this.options;
    const { isDryRun } = this.config;
    const { latestVersion } = this.config.getContext();
    if (!out) return;

    const expandedOptions = castArray(out).map(options => (isString(options) ? { file: options } : options));

    const options = [];
    for (const option of expandedOptions) {
      if (glob.isDynamicPattern(option.file)) {
        const files = await glob(option.file, {
          onlyFiles: true,
          unique: true
        });
        options.push(
          ...files.map(file => ({
            ...option,
            file
          }))
        );
      } else {
        options.push(option);
      }
    }

    return Promise.all(
      options.map(async out => {
        const { file, mimeType, path, consumeWholeFile, versionPrefix = '' } = parseFileOption(out);
        this.log.exec(`Writing version to ${file}`, isDryRun);

        const type = getFileType(file, mimeType);

        let data;
        let exists = true;

        try {
          data = readFileSync(file, 'utf8');
        } catch (error) {
          if (isDryRun && error.code !== 'ENOENT') throw error;
          exists = false;
          data = type === 'text' ? latestVersion : '{}';
        }

        const save = async contents => {
          if (!isDryRun) return writeFileSync(file, contents);
          const before = exists ? data : '';
          if (before === contents) return this.log.info(`No changes to ${file}`);
          if (before.length + contents.length > 256 * 1024) return this.log.info(`Preview too large for ${file}`);

          const [{ createPatch }, { patchCoordinates }] = await Promise.all([
            import('diff'),
            import('@mattbusel/throng-review/coordinates')
          ]);
          const diff = createPatch('manifest', before, contents, '', '', { context: 0, maxEditLength: 2000 });
          if (!diff) return this.log.info(`Preview too large for ${file}`);

          const edits = [];
          let previous;
          for (const row of patchCoordinates(diff)) {
            if (row.type === 'context') continue;
            const line = row.type === 'added' ? row.newLine : row.oldLine;
            if (previous?.type === row.type && previous.end + 1 === line) {
              previous.end = line;
            } else {
              previous = { type: row.type, start: line, end: line };
              edits.push(previous);
            }
          }
          const summary = edits
            .slice(0, 6)
            .map(({ type, start, end }) => (type === 'added' ? '+' : '-') + start + (start === end ? '' : '-' + end));
          if (edits.length > 6) summary.push('...');
          this.log.info(`Would edit ${file} at lines ${summary.join(', ')}`);
        };

        const newline = detectNewline(data);
        const parsed = await parse(data, type);
        const indent = isString(data) ? detectIndent(data).indent || '  ' : null;

        if (typeof parsed !== 'string') {
          castArray(path).forEach(path => set(parsed, path, versionPrefix + version));
        }

        switch (type) {
          case 'json':
            return save(JSON.stringify(parsed, null, indent) + '\n');
          case 'yaml':
            return save(dumpYaml(parsed, { indent: indent.length }));
          case 'toml':
            return save(patch(data, parsed).replace(/(\r?\n)/g, newline));
          case 'ini':
            return save(ini.encode(parsed));
          case 'xml':
          case 'html':
            const element = parsed(path);
            if (!element.length) {
              throw new Error(`Failed to find the element with the provided selector: ${path}`);
            }

            // If we just used the parsed.html() or parsed.xml() function, cheerio will modify:
            // - html doctype
            // - html head
            // - encode special characters in strings too eagerly (https://github.com/cheeriojs/cheerio/issues/4045)
            const previousContents = element.prop('outerHTML');
            element.text(version);
            const contents = data.replace(previousContents.trim(), element.prop('outerHTML').trim());
            return save(contents);
          default:
            const escaped = (latestVersion || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const versionMatch = new RegExp(escaped, 'g');
            const write = parsed && !consumeWholeFile ? parsed.replace(versionMatch, version) : version + EOL;
            return save(write);
        }
      })
    );
  }
}

export default Bumper;
