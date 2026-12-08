const webpackConfig = require('./webpack.config');
delete webpackConfig.entry; // Karma will supply the entry points
webpackConfig.devtool = 'inline-source-map';

// karma-webpack manages its own output; remove production output config
// and CleanWebpackPlugin to avoid mkdir errors on fresh checkouts
// where dist/public does not exist yet.
delete webpackConfig.output;
webpackConfig.plugins = webpackConfig.plugins.filter(
    // Karma serves its own runner. Keep the production index intact.
    (plugin) => !['CleanWebpackPlugin', 'HtmlWebpackPlugin'].includes(plugin.constructor.name)
);

// The production bundle has separate Babel rules for Polymer JS and React JSX.
for (const rule of webpackConfig.module.rules) {
    if (!rule.use || rule.use.loader !== 'babel-loader') continue;
    const options = rule.use.options;
    options.plugins = [...(options.plugins || []), ['istanbul', {
        include: ['public/**/*.{js,jsx}'],
        exclude: ['public/**/*_test.{js,jsx}'],
        extension: ['.js', '.jsx'],
    }]];
}

module.exports = (config) => config.set({
    basePath: '',
    browsers: ['ChromeHeadlessTest'],
    customLaunchers: {
        ChromeHeadlessTest: {
            base: 'ChromeHeadless',
            flags: ['--no-sandbox'],
        },
    },
    frameworks: ['jasmine', 'webpack'],
    files: [
        'public/index_test.js',
        /* Served-only fixtures for real iframe navigation tests. */
        {
            pattern: 'test_fixtures/*.html',
            included: false,
            served: true,
            watched: false,
        },
    ],
    exclude: [],
    preprocessors: {
        'public/index_test.js': ['webpack', 'sourcemap'],
    },
    webpack: webpackConfig,
    webpackMiddleware: {stats: 'errors-only'},
    reporters: ['progress', 'kjhtml'],
    coverageIstanbulReporter: {
        'reports': ['html', 'text', 'json-summary'],
        'fixWebpackSourcePaths': true,
        'skipFilesWithNoCoverage': false,
        'report-config': {
            'json-summary': {file: 'public/coverage-summary.json'},
            html: {
                subdir: 'public',
            },
        },
    },
});
